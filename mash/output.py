"""JSON line output for `mash serve` and `mash worker`.

Many threads write to stdout in these processes. If a daemon thread holds the
stdout lock when Python exits, Python aborts with "could not acquire lock for
<stdout> at interpreter shutdown" (SIGABRT). Thus these processes stop all
writes and then exit with os._exit, without the interpreter shutdown.
"""
import json
import os
import sys
import threading
import traceback


class Output:
    """Write one JSON object for each line. Safe to use from many threads."""

    def __init__(self, stream=None):
        self.stream = stream or sys.stdout
        self.lock = threading.Lock()
        self.closed = False

    def write(self, msg):
        line = json.dumps(msg, ensure_ascii=False) + "\n"
        with self.lock:
            if self.closed:
                return
            self.stream.write(line)
            self.stream.flush()

    def close(self, timeout=5.0):
        """Wait for a write in progress, then ignore all later writes."""
        acquired = self.lock.acquire(timeout=timeout)
        self.closed = True
        if acquired:
            self.lock.release()
        return acquired


def run_and_exit(run, output):
    """Call `run` and exit the process with its return code.

    Do not return to the interpreter shutdown, because daemon threads can
    still write to stdout or stderr.
    """
    try:
        code = run()
    except KeyboardInterrupt:
        code = 130
    except BaseException:
        traceback.print_exc()
        code = 1
    output.close()
    try:
        sys.stderr.flush()
    except (OSError, ValueError):
        pass
    os._exit(code if isinstance(code, int) else 1)
