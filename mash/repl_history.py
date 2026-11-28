"""Persistent history for lines entered at the mash prompt."""
import json
import os
import fcntl

LIMIT = 1000


class ReplHistory:
    def __init__(self, path, readline, warn):
        self.path, self.readline, self.warn = path, readline, warn
        self.warned = False
        readline.set_auto_history(False)
        readline.clear_history()
        try:
            for entry in self._update():
                readline.add_history(entry)
        except (OSError, ValueError) as exc:
            self._warning(exc)

    def _warning(self, exc):
        if not self.warned:
            self.warn(f"Cannot save or read command history: {exc}. History remains available in this process.")
            self.warned = True

    def _update(self, entry=None):
        if entry is None and not self.path.exists():
            return []
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(fd, "r+", encoding="utf-8") as file:
            fcntl.flock(file, fcntl.LOCK_EX)
            os.fchmod(file.fileno(), 0o600)
            entries = []
            for line in file:
                value = json.loads(line)
                if not isinstance(value, str):
                    raise ValueError("Invalid history entry.")
                entries.append(value)
            if entry is not None:
                if not entries or entries[-1] != entry:
                    entries.append(entry)
                entries = entries[-LIMIT:]
                file.seek(0)
                file.truncate()
                for value in entries:
                    file.write(json.dumps(value, ensure_ascii=False) + "\n")
                file.flush()
            return entries[-LIMIT:]

    def add(self, text):
        if not text.strip():
            return
        count = self.readline.get_current_history_length()
        if count and self.readline.get_history_item(count) == text:
            return
        self.readline.add_history(text)
        if self.readline.get_current_history_length() > LIMIT:
            self.readline.remove_history_item(0)
        try:
            self._update(text)
        except (OSError, ValueError) as exc:
            self._warning(exc)
