"""Run one OpenCode ACP process and one session for each Mash role.

OpenCode (`opencode acp`) uses the same ACP v1 flow as Antigravity. This
module keeps only the differences that OpenCode 2.4.6 shows on the wire:

- Mash supports OpenCode 2.4.6 or later. That is a mash support choice: 2.4.6
  is the version that passed the mash live checks. OpenCode 1.x does not give
  the native `question` tool to ACP clients.
- The effort option has the configId `effort`.
- The session modes are OpenCode agents, for example `build` and `plan`.
  Agents have different permission rules, so mash never changes the agent.
  A turn that must write a protocol log cannot use the read-only `plan` agent;
  the engine checks `read_only_agent()` before such a turn.
- The native `question` tool sends an `elicitation/create` form. The free-text
  field of question `qN` is `qN_custom`. For a multiple choice, OpenCode adds
  that text to the selected options. The field title is a short header and the
  field description is the question.
- `session/resume` returns no session ID, and an absent session is a
  `session not found: <id>` error. Mash then starts a replacement session
  (FR-5.5).
- Without a configured model, OpenCode (2.4.5 and later) uses the model of the
  latest saved session, in any project, as the default of a new session. A
  model lookup changes the model of its temporary session. Mash deletes that
  session after the lookup, and a per-user lock keeps other mash default-model
  reads and session starts from running while such a lookup is active.
"""

import contextlib
import fcntl
import os
import re
import stat
import time
from pathlib import Path

from .antigravity_host import AntigravityHost, discover as _discover
from .hosts import HOSTS, HostStartError, is_session_not_found
from .models import config_option
from .permissions import opencode_support_error

# The longest wait for a model lookup of another mash request or process.
LOCK_TIMEOUT = 120


def lock_dir():
    """Return the private per-user directory of the OpenCode lock: `/tmp/mash-<uid>`.

    The path is fixed. It does not depend on `~/.mash`, `--state-dir`,
    `MASH_STATE_DIR`, `TMPDIR`, or another environment variable, so all mash
    processes of one user use the same lock.
    """
    return Path("/tmp") / f"mash-{os.getuid()}"


def lock_path():
    return lock_dir() / "opencode-default-model.lock"


def _private_dir(path):
    """Create `path` for this user only, or raise HostStartError when it is not safe."""
    try:
        path.mkdir(mode=0o700, exist_ok=True)
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise HostStartError(f"Mash cannot use {path} for its OpenCode lock: another user or a link owns it. "
                                 "Remove it, then retry.")
        if info.st_mode & 0o077:
            os.chmod(path, 0o700)
    except OSError as exc:
        raise HostStartError(f"Mash cannot create its OpenCode lock directory {path}: {exc}") from exc


def _open_lock():
    path = lock_path()
    _private_dir(path.parent)
    try:
        return path, os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    except OSError as exc:
        raise HostStartError(f"Mash cannot open its OpenCode lock file {path}: {exc}") from exc


def _try_flock(fd, path, exclusive):
    """Return True when the lock is held, False when another holder has it. Raise HostStartError on an error."""
    try:
        fcntl.flock(fd, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False
    except OSError as exc:
        # For example ENOLCK. This is a setup problem, not a wait.
        raise HostStartError(f"Mash cannot lock its OpenCode lock file {path}: {exc}") from exc


def check_lock():
    """Return an error text when the OpenCode lock cannot be used, else None. The probe uses it.

    A lock that another mash process holds now is usable. Any other problem is
    returned as text; this function does not raise.
    """
    try:
        path, fd = _open_lock()
        try:
            if _try_flock(fd, path, exclusive=False):
                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)
        return None
    except HostStartError as exc:
        return str(exc)
    except Exception as exc:  # The probe of every provider must continue.
        return f"Mash cannot use its OpenCode lock: {exc}"


@contextlib.contextmanager
def default_model_lock(exclusive, timeout=None):
    """Hold the per-user OpenCode default-model lock.

    A lookup that changes the model of a temporary session holds it
    exclusively until that session is deleted. Reads of the default model and
    role session starts hold it shared. flock locks conflict also between two
    descriptors of one process, so this also orders concurrent requests of
    one `mash serve` process.
    """
    path, fd = _open_lock()
    try:
        deadline = time.monotonic() + (LOCK_TIMEOUT if timeout is None else timeout)
        while not _try_flock(fd, path, exclusive):
            if time.monotonic() >= deadline:
                raise HostStartError("Another OpenCode model lookup did not end in time. Retry.")
            time.sleep(0.05)
        yield
    finally:
        # Closing the descriptor releases the lock.
        os.close(fd)


class OpenCodeHost(AntigravityHost):
    provider = "opencode"
    LABEL = "OpenCode"
    COMMAND = ("opencode", "acp")
    HOST_DESCRIPTION = "opencode acp"
    EFFORT_ID = "effort"
    OTHER_SUFFIX = "_custom"
    HEADER_TITLE = True
    OTHER_ADDS = True
    RESUME_RETURNS_ID = False
    READ_ONLY_AGENTS = frozenset({"plan"})
    # The agent (ACP mode) of the session.
    agent = None

    def start(self, resume=None):
        if self.discovery:
            # discover() holds the lock until the temporary session is deleted.
            return super().start(resume)
        with default_model_lock(exclusive=False):
            return super().start(resume)

    def discovery_lock(self):
        # Only a lookup that changes the model can change the default for other sessions.
        return default_model_lock(exclusive=bool(self.model))

    def _check_agent(self, init):
        version = (init.get("agentInfo") or {}).get("version")
        error = opencode_support_error(version)
        if error:
            raise HostStartError(error)

    def _set_mode(self, session):
        # Keep the user's agent and its permission rules.
        self.agent = config_option(session, "mode").get("currentValue")
        return session

    def read_only_agent(self):
        """Return the agent name when it cannot write a protocol log, else None."""
        return self.agent if self.agent in self.READ_ONLY_AGENTS else None

    def discard_discovery_session(self):
        session_id = getattr(self, "session_id", None)
        if not self.discovery or not session_id or getattr(self, "rpc", None) is None:
            return
        try:
            self._call("session/delete", {"sessionId": session_id})
        except (HostStartError, OSError, ValueError, TypeError, AttributeError) as exc:
            raise ValueError(f"OpenCode did not delete the temporary model session {session_id}. "
                             f"Its model can now be the OpenCode default model. {exc}") from exc

    def _session_missing(self, resume):
        method, error = self.last_error or (None, None)
        if method != "session/resume" or not isinstance(error, dict):
            return False
        message = error.get("message")
        if isinstance(message, str):
            # OpenCode adds the JSON-RPC error name before the message.
            message = re.sub(r"^\s*invalid params:\s*", "", message, flags=re.IGNORECASE)
        return is_session_not_found({**error, "message": message}, session_id=resume)


def discover(workspace, timeout, model):
    return _discover(workspace, timeout, model, host_class=OpenCodeHost)


HOSTS[OpenCodeHost.provider] = OpenCodeHost
