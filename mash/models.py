"""Read model choices from the installed provider without a task prompt."""
import time
from dataclasses import dataclass, field

from . import __version__
from .permissions import grok_auth_error
from .protocol import CLAUDE_CONTROL_TYPES, claude_control_parts, send_claude_control_error
from .transport import JsonRpc, spawn, which_or_raise


@dataclass
class EffortOptions:
    levels: tuple[str, ...] | None = None
    default: str | None = None
    reason: str = "The provider did not report effort choices for this model."


def _levels(values):
    if not isinstance(values, list) or not values or any(not _model(v) for v in values):
        return None
    return tuple(dict.fromkeys(values))


@dataclass
class ModelCatalog:
    choices: list[tuple[str, str]] = field(default_factory=list)
    default: str | None = None
    resolved: dict[str, str] = field(default_factory=dict)
    efforts: dict[str, EffortOptions] = field(default_factory=dict)

    def effort_options(self, model):
        value = model if model is not None else self.default
        if value in self.efforts:
            return self.efforts[value]
        for alias, resolved in self.resolved.items():
            if value is not None and resolved == value and alias in self.efforts:
                return self.efforts[alias]
        return EffortOptions()

    def label(self, value, name):
        model = self.resolved.get(value)
        if model and model != value:
            return f"{name} ({model}; alias: {value})"
        return f"{name} ({value})" if name != value else value


def _model(value):
    return value.strip() if isinstance(value, str) and value.strip() else None


def _choices(rows, id_key, name_key):
    choices = {}
    for row in rows:
        if not isinstance(row, dict) or row.get("hidden"):
            continue
        value = row.get(id_key)
        if not isinstance(value, str) or not value.strip():
            continue
        name = row.get(name_key)
        choices.setdefault(value, name if isinstance(name, str) and name else value)
    return list(choices.items())


# ACP providers report effort choices only for the model of a live session.
# Mash starts one more session without a prompt to read them for another model.
LIVE_EFFORT_PROVIDERS = frozenset({"grok", "antigravity", "opencode"})


def discover_models(provider, workspace, timeout=20, *, model=None):
    """Return model choices and the default. Raise on failure or an empty list."""
    if provider == "antigravity":
        from .antigravity_host import discover
        return discover(workspace, timeout, model)
    if provider == "opencode":
        from .opencode_host import discover
        return discover(workspace, timeout, model)
    command = which_or_raise(provider)
    if provider == "claude":
        args = [command, "-p", "--input-format", "stream-json",
                "--output-format", "stream-json", "--verbose"]
    elif provider == "codex":
        args = [command, "app-server", "--listen", "stdio://"]
    elif provider == "grok":
        args = [command, "agent", "--no-leader", "stdio"]
    elif provider == "muse":
        # Ephemeral host: discovery sends no task prompt and keeps no log.
        args = [command, "serve", "--no-session-log"]
    else:
        raise ValueError("This provider cannot list models.")
    proc = spawn(args, cwd=workspace)
    deadline = time.monotonic() + timeout
    rpc = JsonRpc(proc)

    def receive(matches):
        while time.monotonic() < deadline:
            msg = rpc.read_message(min(0.25, max(0.01, deadline - time.monotonic())))
            if msg is not None:
                if provider == "claude" and msg.get("type") in CLAUDE_CONTROL_TYPES:
                    _, req_rid, req_sub = claude_control_parts(msg)
                    send_claude_control_error(proc, req_rid, req_sub)
                    continue
                if matches(msg):
                    return msg
            if proc.poll() is not None and proc.stdout_q.empty():
                raise ValueError("The provider stopped before it returned models.")
        raise ValueError("The model request timed out.")

    def request(method, params):
        rid = rpc.request(method, params, jsonrpc=provider in ("grok", "muse"))
        msg = receive(lambda msg: msg.get("id") == rid and
                      ("result" in msg or "error" in msg))
        if "error" in msg:
            sign_in = grok_auth_error(msg["error"], command) if provider == "grok" else None
            raise ValueError(sign_in or "The provider rejected the model request.")
        return msg["result"]

    try:
        default = None
        resolved = {}
        efforts = {}
        if provider == "claude":
            proc.send_line({"type": "control_request", "request_id": "mash-models",
                            "request": {"subtype": "initialize"}})
            msg = receive(lambda msg: msg.get("type") == "control_response" and
                          msg.get("response", {}).get("request_id") == "mash-models")
            response = msg["response"]
            if response.get("subtype") != "success":
                raise ValueError("The provider rejected the model request.")
            rows = response.get("response", {}).get("models", [])
            choices = _choices(rows, "value", "displayName")
            choices = [(value, "Claude recommended" if value == "default" else name)
                       for value, name in choices]
            for row in rows:
                if isinstance(row, dict):
                    value, model = _model(row.get("value")), _model(row.get("resolvedModel"))
                    if value and model:
                        resolved.setdefault(value, model)
                    if value:
                        levels = (() if row.get("supportsEffort") is False else
                                  _levels(row.get("supportedEffortLevels")))
                        efforts.setdefault(value, EffortOptions(levels))
            # The default alias can differ from the user's configured model.
            # Read the applied model without starting a turn.
            try:
                proc.send_line({"type": "control_request", "request_id": "mash-settings",
                                "request": {"subtype": "get_settings"}})
                msg = receive(lambda msg: msg.get("type") == "control_response" and
                              msg.get("response", {}).get("request_id") == "mash-settings")
                response = msg["response"]
                if response.get("subtype") == "success":
                    applied = response.get("response", {}).get("applied", {})
                    default = _model(applied.get("model"))
                    for value, options in efforts.items():
                        if default and (value == default or resolved.get(value) == default):
                            effort = _model(applied.get("effort"))
                            options.default = effort if options.levels and effort in options.levels else None
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                pass  # Older providers can return models but not settings.
        elif provider == "codex":
            request("initialize", {"clientInfo": {"name": "mash", "version": __version__}})
            rpc.notify("initialized", {}, jsonrpc=False)
            rows, cursors = [], set()
            params = {}
            while True:
                result = request("model/list", params)
                rows.extend(result.get("data", []))
                cursor = result.get("nextCursor")
                if not cursor:
                    break
                if cursor in cursors:
                    raise ValueError("The provider repeated a model list page.")
                cursors.add(cursor)
                params = {"cursor": cursor}
            choices = _choices(rows, "model", "displayName")
            for row in rows:
                if isinstance(row, dict) and _model(row.get("model")):
                    supported = row.get("supportedReasoningEfforts")
                    levels = (() if supported == [] else _levels([
                        item.get("reasoningEffort") if isinstance(item, dict) else None
                        for item in supported]) if isinstance(supported, list) else None)
                    efforts[row["model"]] = EffortOptions(levels)
            try:
                config = request("config/read", {"cwd": str(workspace), "includeLayers": False})
                default = _model(config["config"].get("model"))
                if default is None:
                    default = next((_model(row.get("model")) for row in rows
                                    if isinstance(row, dict) and row.get("isDefault")), None)
                for row in rows:
                    if isinstance(row, dict) and row.get("model") in efforts:
                        effort = (_model(config["config"].get("model_reasoning_effort")) or
                                  _model(row.get("defaultReasoningEffort")))
                        options = efforts[row["model"]]
                        options.default = effort if options.levels and effort in options.levels else None
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                pass
        elif provider == "muse":
            from .muse_host import command_id
            request("initialize", {
                "clientInfo": {"name": "mash", "version": __version__},
                "capabilities": {"userInputDialogs": True}})
            rpc.notify("initialized")
            rows = request("model/list", {}).get("models", [])
            seen: dict[str, str] = {}
            for row in rows:
                if not isinstance(row, dict):
                    continue
                value = _model(row.get("modelId"))
                if not value:
                    continue
                name = row.get("displayLabel")
                seen.setdefault(
                    value, name if isinstance(name, str) and name else value)
            choices = list(seen.items())
            # The catalog default can differ from the session default, so
            # read the model from a fresh session without a task prompt.
            started = request("session/start", {
                "commandId": command_id(),
                "workspaceRoot": str(workspace),
                "approvalMode": "promptUnmatched"})
            session = started.get("session", {})
            default = _model(session.get("modelId"))
            if model is not None and model != default:
                request("session/setModel", {
                    "commandId": command_id(), "sessionId": session["sessionId"],
                    "model": {"modelId": model}})
                flagged = request("model/list", {"sessionId": session["sessionId"]})
                active = [row.get("modelId") for row in flagged.get("models", [])
                          if isinstance(row, dict) and row.get("isActive")]
                if active != [model]:
                    raise ValueError("Muse did not apply the selected model.")
                default = model
            # No per-model effort discovery interface is verified; explicit
            # muse efforts are rejected until one is confirmed.
        else:
            request("initialize", {"protocolVersion": 1, "clientCapabilities": {},
                                  "clientInfo": {"name": "mash", "version": __version__}})
            session = request("session/new", {"cwd": str(workspace), "mcpServers": []})
            config = config_option(session, "model")
            legacy = session.get("models") or {}
            choices = (_choices(config.get("options", []), "value", "name") if config else
                       _choices(legacy.get("availableModels", []), "modelId", "name"))
            default = _model(config.get("currentValue")) if config else _model(legacy.get("currentModelId"))
            if model is not None and model != default:
                session = request("session/set_config_option", {
                    "sessionId": session["sessionId"], "configId": "model", "value": model})
                applied = config_option(session, "model")
                if _model(applied.get("currentValue")) != model:
                    raise ValueError("Grok did not apply the selected model.")
            selected_model = model or default
            if selected_model:
                option = config_option(session, "reasoning_effort")
                if option:
                    levels = _levels([value for value, _ in _choices(option.get("options", []), "value", "name")])
                    current = _model(option.get("currentValue"))
                    efforts[selected_model] = EffortOptions(levels, current if levels and current in levels else None)
                elif isinstance(session.get("configOptions"), list):
                    efforts[selected_model] = EffortOptions(())
        if not choices:
            raise ValueError("The provider returned no model choices.")
        return ModelCatalog(choices, default, resolved, efforts)
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError("The provider returned an invalid model list.") from exc
    finally:
        proc.terminate(cleanup_seconds=0.2)


def config_option(data, key):
    return next((option for option in data.get("configOptions", [])
                 if isinstance(option, dict) and option.get("id") == key), {})


def discover_efforts(provider, workspace, model):
    return discover_models(provider, workspace, model=model).effort_options(model)


def validate_efforts(roles, workspace):
    """Validate explicit choices before a task prompt or a saved-state change."""
    catalogs = {}
    options_cache = {}
    for role, choice in roles.items():
        # A chat has no reviewer.
        effort = choice.get("effort") if choice else None
        if effort is None:
            continue
        provider = choice["provider"]
        try:
            if provider not in catalogs:
                catalogs[provider] = discover_models(provider, workspace)
            options = catalogs[provider].effort_options(choice["model"])
            key = (provider, choice["model"])
            if provider in LIVE_EFFORT_PROVIDERS and options.levels is None:
                if key not in options_cache:
                    options_cache[key] = discover_efforts(provider, workspace, choice["model"])
                options = options_cache[key]
            if options.levels is None:
                raise ValueError(options.reason)
            if effort not in options.levels:
                raise ValueError(f"Supported efforts: {', '.join(options.levels) or 'none'}.")
        except (OSError, ValueError) as exc:
            raise ValueError(f"Cannot use effort {effort} for {role} / {provider} / "
                             f"{choice['model'] or 'provider default'}: {exc}") from exc
