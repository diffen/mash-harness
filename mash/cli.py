"""Interactive mash command line."""
import argparse
import copy
import os
import sys
import tempfile
from pathlib import Path
from . import __version__
from .exchange import initialize_workspace
from .config import PROVIDERS, config_path, positive, probe, probe_error, read_config, save_defaults, save_roles, settings
from .engine import Engine, YOLO_WARNING
from .models import LIVE_EFFORT_PROVIDERS, ModelCatalog, discover_models, discover_efforts, validate_efforts
from .state import Conversation, list_conversations
from .ui import UI

HELP = """/roles                   Show current role assignments.
/roles implementer       Change the implementer provider, model, and effort.
/roles reviewer          Change the reviewer provider, model, and effort.
/roles all               Select both roles before a new conversation.
                         Reviewer "none" makes new conversations chats.
/save-defaults           Save current role choices for future runs.
/max-reviews [N]         Show or set the total accepted-review limit.
/status                  Show conversation settings and state.
/implementer [TEXT]       Start the implementer.
/reviewer [TEXT]          Start the reviewer.
/clarify TEXT             Save one note for both roles.
/clear /new /abort        Abort the current task and wait for a new conversation.
/rename [NAME]           Set the conversation name, or edit or clear it.
/resume                  Select an incomplete conversation for this workspace.
/reopen TEXT             Continue a completed conversation with follow-up instructions.
                         The implementer starts. Both roles get TEXT.
/chat [TEXT]             Pause the reviewer and chat directly with the implementer.
                         If TEXT is given, send it as the first chat message.
/reset-session [ROLE]    Clear a saved provider session and keep the same role settings.
/yolo                    Approve tool actions without permission questions.
/yolo off                Restore permission questions.
/brainstorm [TOPIC]       Start a discussion with two or more agents.
/panel                   Show Brainstorm controls. Use /clear to leave the panel.
/help                    Show these commands.
Ctrl-C during a turn stops that turn. Ctrl-C at this prompt exits mash.

Chat (a conversation without a reviewer; start mash with --reviewer none,
select reviewer "none" with /roles reviewer, or use /chat on a task):
TEXT                     Send TEXT to the agent. The prompt is "mash chat>".
/review [TEXT]           Add or bring back a reviewer. TEXT is the follow-up instructions.
                         The agent writes an implementation log, then the review loop starts.
/reset-session           Clear the saved implementer session and start fresh on the next message.
/clear /new              Leave the chat. It stays saved; use /resume to continue it."""

NO_REVIEWER = "none (chat with the implementer only)"
CHAT_ONLY = ("This conversation is a chat. Send a message, use /review to add a reviewer, "
             "or use /clear to leave the chat.")


def provider_status(result):
    if not result['available']:
        return 'unavailable'
    if result.get('relay', True):
        return 'available'
    # The detail gives the reason. An update corrects only some reasons.
    return 'installed; update required' if result.get('update_required', True) else 'installed; cannot start'


def parser():
    p = argparse.ArgumentParser(prog="mash", description="Multi Agent Super Harness")
    p.add_argument("--version", action="version", version=f"mash {__version__}")
    for role in ("implementer", "reviewer"):
        # Reviewer "none": new conversations are chats with the implementer only.
        p.add_argument("--" + role, choices=PROVIDERS + (("none",) if role == "reviewer" else ()))
        p.add_argument("--" + role + "-model")
        p.add_argument("--" + role + "-effort")
    p.add_argument("--debug", action="store_true", help="Show full prompts and raw provider events.")
    p.add_argument("--workspace", default=str(Path.cwd()))
    p.add_argument("--max-reviews", type=positive)
    p.add_argument("--permission-mode", choices=("relay", "bypass"), default="relay")
    p.add_argument("--yolo", action="store_true")
    p.add_argument("--state-dir", default=os.environ.get("MASH_STATE_DIR", str(Path.home() / ".mash")))
    commands = p.add_subparsers(dest="command")
    serve = commands.add_parser("serve", help="Run the JSON-RPC backend for the desktop GUI.")
    doctor = commands.add_parser("doctor")
    doctor.add_argument("--deep", action="store_true")
    conv = commands.add_parser("conversations")
    sub = conv.add_subparsers(dest="conversation_command", required=True)
    ls = sub.add_parser("list")
    rename = sub.add_parser("rename")
    rename.add_argument("id")
    names = rename.add_mutually_exclusive_group(required=True)
    names.add_argument("name", nargs="?")
    names.add_argument("--clear", action="store_true")
    delete = sub.add_parser("delete")
    delete.add_argument("id")
    # State storage options work before or after subcommands.
    for command in (serve, doctor, conv, ls, delete, rename):
        command.add_argument("--state-dir", default=argparse.SUPPRESS)
    return p


class Application:
    def __init__(self, args, config, ui):
        self.args, self.config, self.ui = args, config, ui
        self.workspace = Path(args.workspace).expanduser().resolve()
        if not self.workspace.is_dir():
            raise ValueError(f"Workspace is not a directory: {self.workspace}")
        self.state_dir = Path(args.state_dir).expanduser().resolve()
        self.defaults = settings(args, config)
        # Reviews that a /reopen follow-up gets. This is not the total limit of
        # a conversation: only startup options, configuration, and
        # `/max-reviews N` at the idle prompt set it.
        self.reopen_reviews = self.defaults["max_reviews"]
        self.engine = None

    @property
    def current(self):
        return self.engine.c if self.engine and self.engine.c.incomplete else None

    @property
    def current_chat(self):
        c = self.current
        return c if c and c.chat else None

    def summary(self):
        c = self.engine.c if self.engine else None
        d = c.data if c else self.defaults
        self.ui.show(f"Workspace: {c.data['workspace'] if c else self.workspace}")
        for role, choice in d["roles"].items():
            if choice is None:
                self.ui.show(f"{role}: none (chat with the implementer only)")
                continue
            self.ui.show(f"{role}: {choice['provider'] or 'not selected'} / {choice['model'] or 'provider default'} / effort: {choice.get('effort') or 'provider default'}")
        mode = "Automatic approval: on (YOLO on)" if d['yolo'] else "Permission prompts: on (YOLO off)"
        self.ui.show(f"{mode}; review limit: {d['max_reviews'] if d['max_reviews'] is not None else 'none (chat)'}")
        if c and c.chat:
            suspended = d.get("suspended_reviewer")
            if suspended:
                self.ui.show(
                    f"paused reviewer: {suspended['provider']} / "
                    f"{suspended.get('model') or 'provider default'} / "
                    f"effort: {suspended.get('effort') or 'provider default'}"
                )
            turns = c.data["chat_turns"]
            last = turns[-1]["outcome"] or "running" if turns else "none"
            extra_task = (f"\nPrior task turns: {d['turn_number']}; accepted reviews: {c.review_count}"
                          if c.has_task_to_chat else "")
            self.ui.show(f"Chat: {d['id']}\nChat turns: {len(turns)}; last turn: {last}{extra_task}")
        elif c:
            self.ui.show(f"Conversation: {d['id']}\nStatus: {d['status']}; next role: {d['next_role']}; turn: {d['turn_number']}; phase: {d['turn_phase']}; accepted reviews: {c.review_count}")

        if c and (name := c.name_fields()["name"]):
            self.ui.show(f"Name: {name}")

    def select_roles(self):
        # A reviewer of None is a choice (a chat), not a missing provider.
        missing = [r for r, v in self.defaults["roles"].items() if v is not None and not v["provider"]]
        if not missing:
            return True
        available = []
        for provider in PROVIDERS[:-1]:
            result = probe(provider)
            self.ui.show(f"{provider}: {provider_status(result)}; {result['command']}; {result['detail']}")
            if result["available"]:
                available.append(provider)
        if not available:
            self.ui.show("No provider is available. Check agy, claude, codex, grok, muse, and opencode.")
            return False
        selected = {}
        for role in missing:
            if len(available) == 1:
                selected[role] = available[0]
                self.ui.show(f"Use {available[0]} for {role}; it is the only available provider.")
                continue
            choices = available[:]
            same = selected.get("implementer") or self.defaults["roles"]["implementer"]["provider"]
            if role == "reviewer" and same in available:
                choices.insert(0, "same as the implementer")
            index = self.ui.choose(f"Select the {role} provider.",
                                   choices, cancel=True)
            if index is None:
                self.ui.show("Provider selection cancelled.")
                return False
            selected[role] = same if choices[index] == "same as the implementer" else choices[index]
        for role, provider in selected.items():
            self.defaults["roles"][role]["provider"] = provider
            model_key = role + "_model"
            if getattr(self.args, model_key) is None and model_key not in self.config.get("roles", {}):
                self.defaults["roles"][role]["model"] = self.config.get("agents", {}).get(provider, {}).get("model") or None
        for role, provider in selected.items():
            key = role + "_effort"
            if getattr(self.args, key) is None and key not in self.config.get("roles", {}):
                self.defaults["roles"][role]["effort"] = self.config.get("agents", {}).get(provider, {}).get("effort") or None
        try:
            save_roles(selected)
            self.ui.show(f"Saved role choices to {config_path()}. Edit [roles] in that file to change them.")
        except OSError as exc:
            self.ui.show(f"Cannot save role choices: {exc}. Continue with these choices.")
        return True

    def available_providers(self):
        available = []
        for provider in PROVIDERS[:-1]:
            result = probe(provider)
            self.ui.show(f"{provider}: {provider_status(result)}; {result['detail']}")
            if result["available"]:
                available.append(provider)
        if not available:
            self.ui.show("No provider is available. Check agy, claude, codex, grok, muse, and opencode.")
        return available

    def configure_roles(self, role_name=None):
        c = self.current
        if c and role_name is None:
            self.ui.show("Use /roles implementer or /roles reviewer to change one role in this conversation.")
            return
        if c and c.chat and role_name == "reviewer":
            self.ui.show("A chat has no reviewer. Use /review to add a reviewer to this chat.")
            return
        if c and c.data["turn_phase"] == "finalizing":
            self.ui.show("Finish pending log acceptance before changing a role. Select /implementer or /reviewer first.")
            return
        current_roles = c.data["roles"] if c else self.defaults["roles"]
        available = self.available_providers()
        if not available:
            return
        selected = {}
        catalogs = {}
        effort_cache = {}
        for role in ((role_name,) if role_name else ("implementer", "reviewer")):
            implementer = selected.get("implementer", current_roles["implementer"])
            # Before a conversation, the reviewer can be "none": new conversations are chats.
            choice = self.select_role(role, available, implementer, current_roles[role],
                                      catalogs, effort_cache, allow_none=role == "reviewer" and not c)
            if choice is False:
                self.ui.show("Role selection cancelled. The settings did not change.")
                return
            selected[role] = choice
        self.apply_roles(selected, role_name)

    def select_role(self, role, available, implementer, old, catalogs, effort_cache, allow_none=False, suspended=None):
        """Ask for the provider, model, and effort of one role.

        Return the choice, None for no reviewer (only with `allow_none`), or
        False when the user cancels.
        """
        providers = available[:]
        if role == "reviewer" and implementer["provider"] in available:
            providers.insert(0, "same as the implementer")
        restore_label = None
        if role == "reviewer" and suspended and suspended.get("provider"):
            restore_label = (
                f"restore paused reviewer ({suspended['provider']} / "
                f"{suspended.get('model') or 'provider default'} / "
                f"effort: {suspended.get('effort') or 'provider default'})"
            )
            providers.insert(0, restore_label)
        if allow_none:
            providers.append(NO_REVIEWER)
        index = self.ui.choose(f"Select the {role} provider.",
                               providers, cancel=True)
        if index is None:
            return False
        if restore_label and providers[index] == restore_label:
            return copy.deepcopy(suspended)
        if providers[index] == NO_REVIEWER:
            return None
        provider = implementer["provider"] if providers[index] == "same as the implementer" else providers[index]
        if provider not in catalogs:
            self.ui.show(f"Read available models from {provider}...")
            try:
                catalogs[provider] = discover_models(provider, Path(self.args.workspace).resolve())
            except (OSError, ValueError) as exc:
                self.ui.show(f"Cannot read models from {provider}: {exc} Use the provider default or enter a model ID.")
                catalogs[provider] = ModelCatalog()
        catalog = catalogs[provider]
        choices = catalog.choices
        models = [f"Provider default ({catalog.default or 'model unknown'})"]
        values = [None]
        for value, name in choices:
            models.append(catalog.label(value, name))
            values.append(value)
        keep = old["model"] if old and old["provider"] == provider else None
        if keep and keep not in values:
            models.append(f"Keep current model: {keep}")
            values.append(keep)
        if not choices:
            models.append("Enter a model ID")
        index = self.ui.choose(f"Select the {role} model for {provider}.", models, cancel=True)
        if index is None:
            return False
        model = None
        if index == len(values):
            model = self.ui.ask("Model ID (empty to cancel): ").strip()
            if not model:
                return False
        else:
            model = values[index]
        options = catalog.effort_options(model)
        if provider in LIVE_EFFORT_PROVIDERS and options.levels is None:
            key = (provider, model)
            if key not in effort_cache:
                self.ui.show(f"Read effort choices for the selected {provider} model...")
                try:
                    effort_cache[key] = discover_efforts(provider, self.workspace, model)
                except (OSError, ValueError) as exc:
                    from .models import EffortOptions
                    effort_cache[key] = EffortOptions(reason=f"Cannot read effort choices: {exc}")
            options = effort_cache[key]
        effort = None
        if options.levels == ():
            self.ui.show(f"{provider} does not support effort for this model.")
        else:
            if options.levels is None:
                self.ui.show(options.reason)
            levels = options.levels or ()
            labels = [f"Provider default ({options.default or 'effort unknown'})", *levels]
            index = self.ui.choose(f"Select the {role} reasoning effort for {provider}.", labels, cancel=True)
            if index is None:
                return False
            effort = levels[index - 1] if index else None
        return {"provider": provider, "model": model, "effort": effort}

    def apply_roles(self, selected, role_name=None):
        """Apply role choices to the current conversation or to new conversations."""
        c = self.current
        current_roles = c.data["roles"] if c else self.defaults["roles"]
        if c:
            changed = any(current_roles[role_name].get(key) != selected[role_name].get(key)
                          for key in ("provider", "model", "effort"))
            host = self.engine.hosts.get(role_name)
            if changed and host is not None:
                try:
                    host.stop()
                except Exception as exc:
                    raise RuntimeError(f"Cannot confirm cleanup of the previous {role_name} session: {exc}. The assignment did not change.") from exc
            if c.change_role(role_name, selected[role_name]):
                self.engine.hosts.pop(role_name, None)
                self.engine.efforts_validated = False
                self.sync_settings()
                self.ui.show(f"Saved the new {role_name} assignment. Its next turn will use a new provider session. "
                             "No turn has started. Private session context cannot transfer.")
                self.ui.show("These role settings also apply to new conversations in this workspace during this mash session.")
            else:
                self.ui.show("The role assignment did not change.")
        else:
            self.defaults["roles"].update(selected)
            self.engine = None
            self.ui.show("Role settings apply to new conversations in this mash process. Personal configuration did not change.")
        self.summary()
        self.ui.show("Use /save-defaults to keep these choices for future runs.")

    def check_provider(self, provider):
        error = probe_error(provider, probe(provider))
        if error:
            raise ValueError(error)

    locking = False
    _engine = None

    @property
    def engine(self):
        return self._engine

    @engine.setter
    def engine(self, value):
        if self.locking and self._engine is not None and self._engine is not value:
            if self._engine.c.owner:
                self._engine.c.owner.close()
        self._engine = value

    def start_panel(self, text, cfg, yolo=False):
        from .brainstorm import Panel, check_config, initial
        choices = check_config(cfg)
        for provider in {row["provider"] for row in choices.values()}:
            self.check_provider(provider)
        validate_efforts(choices, self.workspace)
        data = copy.deepcopy(self.defaults)
        data.update(roles=dict(implementer=choices["Agent1"], reviewer=None),
                    brainstorm=initial(cfg), yolo=yolo, permission_mode="bypass" if yolo else "relay")
        c = Conversation.create(self.state_dir, self.workspace, text, data, claim=self.locking)
        self.engine = Panel(c, self.ui)
        self.engine.run(text)

    def start_task(self, text):
        if not self.select_roles():
            return
        for provider in {v['provider'] for v in self.defaults['roles'].values() if v is not None}:
            self.check_provider(provider)
        validate_efforts(self.defaults["roles"], self.workspace)
        c = Conversation.create(self.state_dir, self.workspace, text, copy.deepcopy(self.defaults), claim=self.locking)
        self.engine = Engine(c, self.ui)
        self.engine.efforts_validated = True
        self.summary()
        if c.chat:
            # The first message is also the saved task text of the chat.
            self.engine.run_chat(text)
            return
        self.start_initial_hosts()
        self.engine.run()
        self.sync_settings()

    def chat_message(self, text):
        """Send the next message of the current chat."""
        self.engine.run_chat(text)

    def review_chat(self, text):
        """`/review [TEXT]`: ask for the reviewer and the number of reviews, then add or reinstate the reviewer."""
        c = self.current_chat
        available = self.available_providers()
        if not available:
            return
        implementer = c.data["roles"]["implementer"]
        suspended = c.data.get("suspended_reviewer")
        default = suspended or self.defaults["roles"].get("reviewer")
        choice = self.select_role("reviewer", available, implementer, default, {}, {}, suspended=suspended)
        if not choice:
            self.ui.show("Cancelled. The chat did not change.")
            return
        if c.has_task_to_chat:
            transitions = c.data.get("mode_transitions") or []
            latest_t2c = next((t for t in reversed(transitions) if t.get("kind") == "task_to_chat"), None)
            phase_turns = len(c.data.get("chat_turns") or []) - (latest_t2c["after_chat_turn"] if latest_t2c else 0)
            if latest_t2c and latest_t2c.get("previous_status") == "completed" and phase_turns == 0 and not text.strip():
                text = self.ui.ask("Follow-up instructions (required, empty to cancel): ").strip()
                if not text:
                    self.ui.show("Cancelled. The chat did not change.")
                    return
        while True:
            raw = self.ui.ask(f"Number of reviews (empty for {self.reopen_reviews}): ").strip()
            if not raw:
                reviews = self.reopen_reviews
                break
            try:
                reviews = positive(raw)
                break
            except ValueError as exc:
                self.ui.show(str(exc))
        if c.has_task_to_chat:
            self.reinstate_review(choice, reviews, text)
        else:
            self.add_reviewer(choice, reviews, text)

    def add_reviewer(self, choice, reviews, text=""):
        """Make a pure initial chat a normal task, then start the implementer handoff turn."""
        c = self.current_chat
        if c is None:
            raise ValueError("Only a chat can get a reviewer.")
        if c.has_task_to_chat or c.data.get("schema_version") != 2:
            raise ValueError("This chat came from a task. Use reinstate_review to bring back the reviewer.")
        self.check_provider(choice["provider"])
        validate_efforts({"reviewer": choice}, self.workspace)
        c.add_reviewer(choice, reviews, text)
        self.engine.efforts_validated = False
        self.sync_settings()
        self.ui.show(f"Added the reviewer {choice['provider']} / {choice.get('model') or 'provider default'} / "
                     f"effort: {choice.get('effort') or 'provider default'}. Review limit: {reviews}. "
                     "The conversation is now a task. The implementer writes an implementation log of the chat result. Then the reviewer checks it.")
        if text.strip():
            self.ui.show("Review instructions:")
            self.ui.show_user_text(text.strip())
        self.start_initial_hosts()
        self.engine.run("implementer")
        self.sync_settings()

    def reinstate_review(self, choice, reviews, text=""):
        """Bring back the reviewer on a task-derived chat (or add on an initial chat) and start the implementer."""
        c = self.current_chat
        if c is None:
            raise ValueError("Only a chat can reinstate a reviewer.")
        if not c.has_task_to_chat and c.data.get("schema_version") == 2:
            self.add_reviewer(choice, reviews, text)
            return
        self.check_provider(choice["provider"])
        validate_efforts({"reviewer": choice}, self.workspace)
        transition = self.engine.reinstate_review(choice, reviews, text)
        self.sync_settings()
        self.ui.show_mode_change(transition)
        # Start the implementer handoff directly (TC-24). The reviewer resumes when its turn begins.
        self.engine.run("implementer")
        self.sync_settings()

    def enter_chat_command(self, text=""):
        """`/chat [TEXT]`: pause the reviewer and continue with the implementer in chat mode."""
        if self.current and self.current.chat:
            self.ui.show("This conversation is already in chat mode.")
            return
        if not (self.current or (self.engine and self.engine.c.data["status"] == "completed")):
            incomplete = [c for c in list_conversations(self.state_dir, self.workspace, completed=False) if not c.chat and not c.panel]
            completed = list_conversations(self.state_dir, self.workspace, completed=True)
            entries = sorted([*incomplete, *completed], key=lambda c: c.data["updated_at"], reverse=True)
            if not entries:
                self.ui.show("No task exists for this workspace.")
                return
            index = self.pick("Select a task to continue in chat mode.", entries, status=True)
            if index is None:
                return
            chosen = entries[index]
            self.open_conversation(chosen.directory, completed=(chosen.data["status"] == "completed"))
        self.enter_chat(text)

    def enter_chat(self, text=""):
        """Switch the loaded task conversation to single-agent chat mode with the implementer."""
        c = self.engine.c if self.engine else None
        if c is None:
            raise ValueError("No task is selected.")
        transition = self.engine.enter_chat()
        self.ui.show_mode_change(transition)
        self.summary()
        if text.strip():
            self.chat_message(text.strip())
        else:
            self.ui.show("Enter the next message.")

    def reset_session_command(self, extra=""):
        """`/reset-session [ROLE]`: clear a saved provider session without changing role settings."""
        c = self.current
        if not c:
            self.ui.show("No active conversation is loaded.")
            return
        arg = extra.strip()
        if c.chat:
            if arg and arg != "implementer":
                self.ui.show("A chat has only an implementer session. Use /reset-session implementer.")
                return
            role = "implementer"
        else:
            if arg not in ("implementer", "reviewer"):
                self.ui.show("Specify a role: /reset-session implementer or /reset-session reviewer.")
                return
            role = arg
        self.reset_session(role)

    def reset_session(self, role):
        """Clear the saved provider session for `role` and keep its provider, model, and effort."""
        c = self.current
        if not c:
            raise ValueError("Select a role in an incomplete conversation.")
        self.engine.reset_session(role)
        self.ui.show(
            f"Cleared the saved {role} session. The next {role} turn will start a fresh session "
            "with the same provider, model, and effort."
        )

    def start_initial_hosts(self):
        # Start both required hosts before task work. Role prompts are sent on their first turn.
        try:
            for role in ("implementer", "reviewer"):
                host, new, replacement = self.engine.host(role)
                if new:
                    host.needs_role_prompt = True
                if replacement:
                    host.needs_replacement_notice = True
        except BaseException:
            self.engine.stop()
            c = self.engine.c
            c.data["status"] = "interrupted"
            c.save()
            self.ui.show("Host startup did not complete. No task turn ran. "
                         "The conversation is saved for retry. Correct the startup problem, "
                         "then use /implementer. If you restart mash, use /resume first.")
            raise

    def sync_settings(self):
        if self.engine:
            self.defaults = self.conversation_settings(self.engine.c)

    def conversation_settings(self, c, keep_limit=False):
        """Return the new-task settings that come from conversation `c`.

        The total review limit of a continued or reinstated conversation is the
        accepted count plus a follow-up allowance. It is not a limit for new
        tasks, so keep the current one. Pausing a task reviewer to enter chat
        mode must not clear the default reviewer for new tasks.
        """
        keep_limit = (keep_limit or bool(c.data.get("reopenings"))
                      or bool(c.data.get("mode_transitions"))
                      or c.data["max_reviews"] is None)
        keep_roles = c.task_derived_chat
        out = {}
        for key in self.defaults:
            if keep_limit and key == "max_reviews":
                out[key] = copy.deepcopy(self.defaults[key])
            elif keep_roles and key == "roles":
                roles = copy.deepcopy(self.defaults[key])
                roles["implementer"] = copy.deepcopy(c.data[key]["implementer"])
                out[key] = roles
            else:
                out[key] = copy.deepcopy(c.data[key])
        return out

    @staticmethod
    def label(c):
        mark = "[brainstorm] " if c.panel else "[chat] " if c.chat else ""
        name = c.name_fields()["name"]
        title = f"{name} | " if name else ""
        return f"{mark}{c.data['id']} | {c.data['updated_at']} | {title}{c.data['task']}"

    def pick(self, prompt, entries, *, status=False, rename=True):
        while True:
            labels = [(f"[{c.data['status']}] " if status else "") + self.label(c) for c in entries]
            if rename:
                labels.append("Rename a conversation")
            index = self.ui.choose(prompt, labels, cancel=True)
            if index is None or index < len(entries):
                return index
            try:
                self.rename("", entries)
            except (ValueError, OSError) as exc:
                self.ui.show(f"Error: {exc}")

    def rename(self, name, entries=None):
        if entries is None and self.engine:
            c = self.engine.c
        else:
            if entries is None:
                entries = [c for c in list_conversations(self.state_dir)
                           if c.data["workspace"] == str(self.workspace)]
            if not entries:
                self.ui.show("No saved conversation exists for this workspace.")
                return
            index = self.pick("Select a conversation to rename.", entries, status=True, rename=False)
            if index is None:
                return
            c = entries[index]
        if not name:
            self.ui.show(self.label(c))
            choice = self.ui.choose("Change the name.", ["Enter a name", "Use original title"], cancel=True)
            if choice is None:
                return
            name = self.ui.ask("New name (empty to cancel): ").strip() if choice == 0 else None
            if name == "":
                return
        result = c.rename(name)
        self.ui.show(f"Name: {result['name']}" if result["name"] else "Mash now shows the original title.")

    def resume(self):
        entries = list_conversations(self.state_dir, self.workspace)
        if not entries:
            self.ui.show("No incomplete conversation exists for this workspace.")
            return
        index = self.pick("Select a conversation.", entries)
        if index is None:
            return
        self.open_conversation(entries[index].directory)

    def open_conversation(self, directory, completed=False):
        """Load one conversation of this workspace.

        By default, load an incomplete conversation for resume. With
        `completed`, load a completed conversation for /reopen. That path
        does not save: another process can continue the conversation before
        this one does. Conversation.reopen reads the saved state again and
        does the change under a lock.
        """
        owner = Conversation.claim(directory) if self.locking else None
        try:
            c = Conversation.load(directory)
        except BaseException:
            if owner:
                owner.close()
            raise
        c.owner = owner
        wanted = c.data["status"] == "completed" if completed else c.incomplete
        if not wanted or c.data["workspace"] != str(self.workspace):
            if owner:
                owner.close()
            state = "complete" if completed else "incomplete"
            raise ValueError(f"The selected conversation is no longer {state} or its workspace differs.")
        if c.panel:
            from .brainstorm import Panel, display_text
            self.engine = Panel(c, self.ui)
            if not c.observer:
                for e in c.data["brainstorm"]["entries"]:
                    self.ui.show(f"{e['name']} — {display_text(e)}")
                for turn in c.data["brainstorm"]["turns"]:
                    if turn["state"] == "ready":
                        self.ui.show(f"{turn['name']} — {turn.get('held', 'PASS')}")
                self.ui.show("Brainstorm. Use /panel for controls.")
            return
        self.engine = Engine(c, self.ui)
        if completed:
            # Read only. The first turn after /reopen migrates the exchange
            # and restores the workspace logs (Conversation.prepare).
            self.defaults = self.conversation_settings(c, keep_limit=True)
            self.summary()
            return
        c.recover()
        while c.notices:
            self.ui.show(c.notices.pop(0))
        if not c.chat and c.incomplete:
            # The next task turn saves the pending preambles with its other state.
            c.data["resume_pending"] = ["implementer", "reviewer"]
        self.defaults = self.conversation_settings(c)
        self.summary()
        if c.chat:
            self.show_last_chat_turn(c)
        else:
            self.ui.show("The workspace may have changed while mash was stopped.")
        if c.data["yolo"]:
            self.ui.show(YOLO_WARNING)
        if c.chat:
            self.ui.show("Enter the next message.")
        elif not c.incomplete:
            self.ui.show("Conversation completed. The reviewer reported no blocking issue.")

    def show_last_chat_turn(self, c):
        """Show the last message and reply of a resumed chat. The GUI shows the full chat instead."""
        records = c.chat_records()
        if not records:
            return
        last = records[-1]
        self.ui.show(f"Last message (chat turn {last['number']:03d}):")
        self.ui.show_user_text(last["message"])
        if last["reply"]:
            self.ui.show("Last reply:")
            self.ui.show_user_text(last["reply"])
        if last["outcome"] != "replied":
            self.ui.show(f"The last chat turn did not complete ({last['outcome']}). The workspace may contain partial changes.")

    def reopen(self, text):
        """`/reopen TEXT`: continue a completed conversation of this workspace.

        Use the completed conversation that this process shows. Otherwise ask
        the user to select one. The follow-up gets `reopen_reviews` more
        reviews: the startup review limit, or the last `/max-reviews N` at
        the idle prompt.
        """
        if self.current:
            self.ui.show("This conversation is not complete. Use /implementer or /reviewer to continue it.")
            return
        if not text.strip():
            self.ui.show("Enter the follow-up instructions: /reopen TEXT")
            return
        reviews = self.reopen_reviews
        if not (self.engine and self.engine.c.data["status"] == "completed"):
            entries = list_conversations(self.state_dir, self.workspace, completed=True)
            if not entries:
                self.ui.show("No completed conversation exists for this workspace.")
                return
            index = self.pick("Select a completed conversation to continue.", entries)
            if index is None:
                return
            self.open_conversation(entries[index].directory, completed=True)
        self.continue_conversation(text, reviews)

    def continue_conversation(self, text, reviews):
        """Reopen the completed conversation that this process shows, then start the implementer."""
        c = self.engine.c if self.engine else None
        if c is None or c.data["status"] != "completed":
            raise ValueError("Only a completed conversation can continue.")
        follow_up = text.strip()
        c.reopen(follow_up, reviews)
        self.defaults = self.conversation_settings(c)
        self.ui.show_reopen(c, follow_up, reviews)
        if c.data["yolo"]:
            self.ui.show(YOLO_WARNING)
        self.engine.run("implementer", manual=True)
        self.sync_settings()

    def command(self, text):
        parts = text.split(maxsplit=1)
        command = parts[0]
        extra = parts[1] if len(parts) == 2 else ""
        if command == "/rename":
            return self.rename(extra)
        if self.current and self.current.panel:
            if command in ("/clear", "/new"):
                self.engine.stop()
                self.engine = None
                return
            return self.engine.terminal("/panel" if command in ("/help","/status") else text)
        if command == "/brainstorm":
            if self.current:
                raise ValueError("Leave the current conversation first.")
            from .brainstorm import configure
            return configure(self, extra)
        c = self.current
        if c and c.chat:
            if command in {"/implementer", "/reviewer", "/clarify", "/reopen"} or (command == "/max-reviews" and extra):
                self.ui.show(CHAT_ONLY)
                return
            if command == "/chat":
                self.ui.show("This conversation is already in chat mode.")
                return
            if command == "/abort":
                self.ui.show("A chat has no abort. Use /clear to leave the chat.")
                return
            if command in {"/clear", "/new"} and not extra:
                # The chat stays saved and can continue with /resume.
                self.engine.stop()
                self.engine = None
                self.ui.show(f"Left the chat {c.data['id']}. Use /resume to continue it.")
                self.ui.show("Enter text to start a new conversation.")
                return
            if command == "/review":
                self.review_chat(extra)
                return
            if command == "/reset-session":
                self.reset_session_command(extra)
                return
        elif command == "/review":
            self.ui.show("Use /review only in a chat. A chat is a conversation without a reviewer.")
            return
        if command == "/chat":
            self.enter_chat_command(extra)
            return
        if command == "/reset-session":
            self.reset_session_command(extra)
            return
        if command == "/help" and not extra:
            self.ui.show(HELP)
        elif command == "/roles" and not extra:
            self.summary()
            self.ui.show("Use /roles implementer or /roles reviewer to change one role. Use /roles all before a new conversation.")
        elif command == "/roles" and extra in {"implementer", "reviewer", "all"}:
            self.configure_roles(None if extra == "all" else extra)
        elif command == "/max-reviews":
            old = c.data["max_reviews"] if c else self.defaults["max_reviews"]
            limit = old
            if extra:
                limit = positive(extra)
                if c:
                    c.set_review_limit(limit)
                    self.defaults["max_reviews"] = limit
                else:
                    self.defaults["max_reviews"] = limit
                    self.reopen_reviews = limit
            count = c.review_count if c else 0
            if c and c.chat:
                old = limit = self.defaults["max_reviews"]
                c = None
            self.ui.show(f"Review limit: {old} -> {limit}." if extra else f"Review limit: {limit}.")
            self.ui.show(f"Accepted reviews: {count}. Remaining reviews: {max(0, limit - count)}.")
            self.ui.show(("Saved for this conversation. Also applies to new conversations in this workspace during this mash session." if extra else "For this conversation.") if c
                         else "For new conversations in this mash process.")
            if not c:
                self.ui.show(f"A /reopen follow-up gets {self.reopen_reviews} more reviews.")
        elif command == "/save-defaults" and not extra:
            roles = (self.engine.c.data if self.engine else self.defaults)["roles"]
            try:
                save_defaults(roles)
            except (OSError, ValueError) as exc:
                self.ui.show(f"Cannot save defaults: {exc}")
                return
            self.ui.show(f"Saved role defaults to {config_path()}.")
            for role, choice in roles.items():
                if choice is None:
                    self.ui.show(f"{role}: none (chat with the implementer only)")
                    continue
                self.ui.show(f"{role}: {choice['provider']} / {choice['model'] or 'provider default'} / effort: {choice.get('effort') or 'provider default'}")
        elif command == "/status" and not extra:
            self.summary()
        elif command == "/resume" and not extra:
            if c:
                self.ui.show("Use /clear before /resume.")
            else:
                self.resume()
        elif command == "/reopen":
            self.reopen(extra)
        elif command in {"/clear", "/new", "/abort"} and not extra:
            if c:
                if c.data["turn_phase"] == "finalizing":
                    c.finalize()
                if c.incomplete:
                    c.data["status"] = "aborted"
                    c.save()
                self.engine.stop()
            self.engine = None
            self.ui.show("Enter text to start a new conversation.")
        elif command == "/yolo" and extra in {"", "off"}:
            enabled = extra != "off"
            if c:
                self.engine.set_yolo(enabled)
            else:
                # A completed conversation must not hide the new process mode.
                self.engine = None
                if enabled:
                    self.ui.show(YOLO_WARNING)
                else:
                    self.ui.show("Permission prompts: on. Automatic approval: off.")
            self.defaults.update(yolo=enabled, permission_mode="bypass" if enabled else "relay")
        elif command == "/clarify" and extra and c:
            c.data["clarify_notes"] = {r: extra for r in ("implementer", "reviewer")}
            c.data.setdefault("user_instructions", []).append({"role": "both", "text": extra})
            c.save()
            self.ui.user_instructions("both", extra)
            self.ui.show("Saved the note for both roles.")
        elif command in {"/implementer", "/reviewer"} and c:
            if c.data["turn_number"] == 0:
                self.start_initial_hosts()
            self.engine.run(command[1:], manual=True, follow_up=extra)
            self.sync_settings()
        else:
            self.ui.show("Command is not available. Use /help.")

    def run(self):
        self.locking = True
        initialize_workspace(self.workspace)
        self.ui.enable_history(config_path().parent / "repl-history.jsonl")
        if self.defaults["yolo"]:
            self.ui.show(YOLO_WARNING)
        try:
            self.select_roles()
        except KeyboardInterrupt:
            self.ui.show("Provider selection cancelled.")
        self.summary()
        self.ui.show("Enter text to start a conversation, /brainstorm to start a panel, /roles to show assignments, or /help.")
        try:
            while True:
                # The prompt tells the user that text is a chat message.
                chat = self.current_chat or (not self.current and self.defaults["roles"]["reviewer"] is None)
                try:
                    text = self.ui.ask_command("mash panel> " if self.current and self.current.panel else "mash chat> " if chat else "mash> ")
                except (EOFError, KeyboardInterrupt):
                    break
                if not text.strip():
                    continue
                try:
                    if text.startswith("/"):
                        self.command(text)
                    elif self.current and self.current.panel:
                        self.engine.terminal(text)
                    elif self.current_chat:
                        self.chat_message(text)
                    elif self.current:
                        self.ui.show("Use /implementer, /reviewer, /clarify, /chat, or /clear.")
                    else:
                        self.start_task(text)
                except KeyboardInterrupt:
                    self.ui.show("Selection cancelled.")
                except (ValueError, OSError, RuntimeError) as exc:
                    self.ui.show(f"Error: {exc}")
        finally:
            if self.current:
                c = self.current
                c.save_on_exit()
                kind = "chat" if c.chat else "conversation"
                self.ui.show(f"Saved {kind}: {c.data['id']}\nWorkspace: {self.workspace}\nState directory: {self.state_dir}\nStart mash with --workspace and --state-dir set to these paths. Enter /resume and select this {kind}.")
            if self.engine:
                self.engine.stop()
        return 0


def selected_providers(args, config):
    """Return the providers of the effective roles, with the same precedence as task startup.

    A command-line role replaces the saved `[roles]` value, and `--reviewer none`
    means no reviewer. An `[agents.<name>]` section only gives settings for a
    provider when it is selected, so it does not select that provider.
    """
    roles = settings(args, config)["roles"]
    return {choice["provider"] for choice in roles.values() if choice and choice.get("provider")}


def doctor(args, config, ui):
    """Check the providers. Most users install only some providers.

    A provider that is not ready fails the check only when the user selected
    it. The check also fails when no provider is ready, or when a deep check fails.
    """
    failed = False
    selected = selected_providers(args, config)
    ready = []
    for provider in PROVIDERS:
        result = probe(provider)
        ui.show(f"{provider}: {provider_status(result)}; {result['command']}; relay: {result['relay']}; {result['detail']}")
        if not result["available"] or not result["relay"]:
            if provider in selected:
                failed = True
                ui.show(f"Problem: your configuration or command selects {provider}, but it is not ready.")
            continue
        if provider != "test":
            ready.append(provider)
        if args.deep:
            with tempfile.TemporaryDirectory(prefix="mash-doctor-") as tmp:
                root = Path(tmp)
                (root / "workspace").mkdir()
                choices = dict(roles={r: {"provider": provider, "model": config.get("agents", {}).get(provider, {}).get("model")} for r in ("implementer", "reviewer")},
                    max_reviews=1, ctrl_c_cleanup_seconds=2, yolo=False, permission_mode="relay")
                c = Conversation.create(root / "state", root / "workspace", "Reply with the word ready. This is a host check.", choices)
                engine = Engine(c, ui)
                try:
                    c.prepare("implementer")
                    ui.begin_turn("implementer", provider,
                                  choices["roles"]["implementer"]["model"],
                                  c.data["turn_number"], c.directory / "implementer-wire.ndjson")
                    host, _, _ = engine.host("implementer")
                    prompt = "Reply with the word ready. Do not change workspace files."
                    if ui.debug:
                        ui.show(f"[mash -> implementer / {provider} / provider default]\n{prompt}")
                    if provider == "test":
                        host.set_turn("task", c.data["assigned_log_path"])
                    answer = host.run_turn(prompt, engine.policy)
                    ui.show(f"Deep check: {answer.status}")
                    failed |= answer.status != "completed"
                except Exception as exc:
                    failed = True
                    ui.show(f"Deep check failed: {exc}")
                finally:
                    engine.stop()
                    ui.end_stream()
    if ready:
        ui.show(f"Ready providers: {', '.join(ready)}. Providers that are not installed are not a problem unless you select them.")
    else:
        failed = True
        ui.show("Problem: no provider is ready. Install and sign in to at least one provider CLI.")
    return int(failed)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["worker"]:
        # Internal command: `mash serve` starts one worker for each open conversation.
        from .gui_worker import main as worker_main
        return worker_main(argv[1:])
    ui = UI()
    try:
        args = parser().parse_args(argv)
        ui.debug = args.debug
        config = read_config()
        if args.command == "serve":
            from .serve import main as serve_main
            return serve_main(args.state_dir)
        if args.command == "doctor":
            return doctor(args, config, ui)
        if args.command == "conversations":
            if args.conversation_command == "list":
                for c in list_conversations(args.state_dir):
                    mode = "brainstorm" if c.panel else "chat" if c.chat else "task"
                    ui.show(f"{c.data['id']} | {mode} | {c.data['status']} | {c.data['workspace']} | {c.data['task']}")
                    if name := c.name_fields()["name"]:
                        ui.show(f"    Name: {name}")
            else:
                root = Path(args.state_dir).expanduser().resolve()
                target = root / args.id
                if target.parent != root or target.is_symlink() or target.name != args.id or args.id.startswith("."):
                    raise ValueError("Invalid conversation identifier.")
                c = Conversation.load(target)
                if args.conversation_command == "rename":
                    c.rename(args.name)
                    ui.show("Conversation name saved.")
                    return 0
                name = c.name_fields()["name"]
                title = f"\nName: {name}" if name else ""
                batches = sorted(c.attachment_batches())
                files = (f"\nDelete attached file copies: {len(batches)} "
                         f"{'folder' if len(batches) == 1 else 'folders'} in {Path(c.data['workspace']) / '.mash' / 'attachments'}"
                         if batches else "")
                index = ui.choose(f"Delete canonical records: {target}\nDelete workspace logs: {c.exchange_root}{files}{title}\nOriginal request: {c.data['task']}", ["Keep", "Delete"])
                if index == 1:
                    c.delete()
                    ui.show("Conversation deleted.")
            return 0
        if not sys.stdin.isatty():
            raise ValueError("Mash requires an interactive terminal. You cannot start a conversation with a single command.")
        return Application(args, config, ui).run()
    except (OSError, ValueError, RuntimeError) as exc:
        ui.show(f"Error: {exc}")
        return 1
    except (EOFError, KeyboardInterrupt):
        return 130
