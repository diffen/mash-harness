"""Line transport for provider host processes."""
from __future__ import annotations
import json
import os
import queue
import shutil
import signal
import subprocess
import threading
import time
from pathlib import Path


def which_or_raise(name):
    path = shutil.which(name)
    if not path:
        raise FileNotFoundError(f"Command not found: {name}")
    return path


class LineProcess:
    def __init__(self, args, cwd, trace_path=None, env=None, on_event=None):
        self.trace_path = trace_path
        self.on_event = on_event or (lambda channel, line: None)
        self.lock = threading.Lock()
        self.proc = subprocess.Popen(args, cwd=cwd, env={**os.environ, **(env or {})},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1, start_new_session=True)
        self.stdout_q = queue.Queue()
        self.stderr_q = queue.Queue()
        self.threads = []
        for stream, q, channel in ((self.proc.stdout, self.stdout_q, "stdout"),
                                   (self.proc.stderr, self.stderr_q, "stderr")):
            thread = threading.Thread(target=self._pump, args=(stream, q, channel), daemon=True)
            thread.start()
            self.threads.append(thread)

    def _record(self, channel, line):
        with self.lock:
            if self.trace_path:
                fd = os.open(self.trace_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
                with os.fdopen(fd, "a", encoding="utf-8") as f:
                    f.write(json.dumps({"time": time.time(), "channel": channel, "line": line}) + "\n")
            self.on_event(channel, line)

    def _pump(self, stream, q, channel):
        try:
            for line in stream:
                self._record(channel, line.rstrip("\n"))
                q.put(line)
        finally:
            stream.close()
            q.put(None)

    def send_line(self, obj):
        line = json.dumps(obj, ensure_ascii=False)
        self._record("stdin", line)
        self.proc.stdin.write(line + "\n")
        self.proc.stdin.flush()

    def read_stdout_line(self, timeout):
        try:
            return self.stdout_q.get(timeout=timeout)
        except queue.Empty:
            return None

    def drain_stderr(self):
        out = []
        while not self.stderr_q.empty():
            line = self.stderr_q.get_nowait()
            if line is not None:
                out.append(line)
        return out

    def poll(self):
        return self.proc.poll()

    def wait(self, timeout):
        try:
            return self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            return None

    def _signal(self, sig):
        try:
            os.killpg(self.proc.pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS can reject signals while the last child in a group is exiting.
            if not self._wait_for_group(0.1):
                raise

    def send_sigint(self):
        self._signal(signal.SIGINT)

    def close_stdin(self):
        try:
            self.proc.stdin.close()
        except (BrokenPipeError, OSError):
            pass

    def group_alive(self):
        self.proc.poll()
        try:
            os.killpg(self.proc.pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            # The operating system still reports a group at this ID.
            pass
        return True

    def _wait_for_group(self, timeout):
        end = time.monotonic() + timeout
        while self.group_alive():
            remaining = end - time.monotonic()
            if remaining <= 0:
                return False
            time.sleep(min(remaining, 0.05))
        return True

    def terminate(self, cleanup_seconds=10):
        # Signal the group even if the provider parent has already stopped.
        self._signal(signal.SIGINT)
        if not self._wait_for_group(cleanup_seconds):
            self._signal(signal.SIGTERM)
            self.wait(1)
            self._signal(signal.SIGKILL)
            self.wait(2)
        self.close_stdin()
        for thread in self.threads:
            thread.join(timeout=1)


def spawn(args, cwd, trace_path=None, env=None, on_event=None):
    return LineProcess(args, cwd, trace_path, env, on_event)


class JsonRpc:
    def __init__(self, proc):
        self.proc = proc
        self._next_id = 1000

    def request(self, method, params=None, jsonrpc=True):
        self._next_id += 1
        msg = {"id": self._next_id, "method": method}
        if jsonrpc:
            msg["jsonrpc"] = "2.0"
        if params is not None:
            msg["params"] = params
        self.proc.send_line(msg)
        return self._next_id

    def notify(self, method, params=None, jsonrpc=True):
        msg = {"method": method, "params": params or {}}
        if jsonrpc:
            msg["jsonrpc"] = "2.0"
        self.proc.send_line(msg)

    def respond(self, req_id, result, jsonrpc=True):
        msg = {"id": req_id, "result": result}
        if jsonrpc:
            msg["jsonrpc"] = "2.0"
        self.proc.send_line(msg)

    def read_message(self, timeout):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            line = self.proc.read_stdout_line(max(0.01, deadline - time.monotonic()))
            if line is None:
                return None
            try:
                msg = json.loads(line)
                if isinstance(msg, dict):
                    return msg
            except json.JSONDecodeError:
                pass
        return None
