"""One desktop turn. Only the worker input thread calls submit()."""
from collections import deque
import threading
import uuid


class Steering:
    def __init__(self, conversation, number, ui, publish, cancelled, refuse):
        self.refuse = refuse
        self.chat = conversation.chat
        self.c = conversation
        self.number = number
        self.ui = ui
        self.publish = publish
        self.cancelled = cancelled
        self.lock = threading.Lock()
        self.target = None
        self.closed = False
        self.inbox = []
        self.submitted = set()
        self.pending = deque()
        self.in_flight = ()
        self.batches = {}
        self.late = False
        self.attach_uuid = None

    def ready(self):
        if self.target or self.closed or self.cancelled():
            return
        # Claude started a queued command as the opening of this turn.
        # It already contains these messages. Do not send them again.
        if self.in_flight:
            self.resolve("applied")
        with self.lock:
            self.target = str(uuid.uuid4())
        self.publish(self.target)

    def submit(self, target, steer_id, text):
        with self.lock:
            if not target or target != self.target or self.closed or steer_id in self.submitted:
                return False
            # A duplicate request can read the index just before the first save.
            self.submitted.add(steer_id)
            self.inbox.append((steer_id, text))
            return True

    def close(self):
        if not self.closed:
            with self.lock:
                self.closed = True
            self.publish(None)

    def carry(self, entries):
        for entry in entries:
            self.pending.append((entry["steer_id"], entry["text"]))
            self.ui.chat_steer(self.number, entry)

    def accept(self):
        # The steer event acknowledges a durable save to the proxy.
        with self.lock:
            incoming, self.inbox = self.inbox, []
        for steer_id, text in incoming:
            if self.cancelled():
                self.refuse(steer_id, "turn_ended")
                continue
            try:
                entry = self.c.record_steer(self.number, steer_id, text)
            except OSError:
                if self.c.has_steer(steer_id):
                    # Recovery must reconcile a save that reached disk.
                    raise
                self.refuse(steer_id, "save_failed")
                continue
            self.carry([dict(entry, text=text)])

    def next_input(self):
        self.ready()
        self.accept()
        if self.in_flight or self.late or not self.pending or self.cancelled():
            return None
        # One receipt covers exactly the messages waiting at dispatch.
        ids = tuple(sid for sid, _ in self.pending)
        text = "\n\n".join(body for _, body in self.pending)
        fields = {"steer_id": ids[0]} if len(ids) == 1 else {"steer_ids": ids}
        self.c.event("chat_steer" if self.chat else "task_steer", number=self.number, text=text, **fields)
        self.in_flight = ids
        return text

    def resolve(self, status, reason=None):
        self._finish_messages(self.in_flight, status, reason)
        self.in_flight = ()

    def track_batch(self, request_id):
        # Antigravity can keep a prompt open until another prompt arrives.
        # Remove this batch from the send queue while we wait for its result.
        self.batches[request_id] = self.in_flight
        for _ in self.in_flight:
            self.pending.popleft()
        self.in_flight = ()

    def resolve_batch(self, request_id, status, reason=None):
        # New agent activity can confirm a batch before its final result.
        # A later result, including cancellation, cannot change that receipt.
        ids = self.batches.get(request_id)
        if ids is None:
            return
        self.c.finish_steers(self.number, ids, status, reason)
        del self.batches[request_id]
        for sid in ids:
            self.ui.chat_steer_status(self.number, sid, status, reason)

    def _finish_messages(self, ids, status, reason):
        self.c.finish_steers(self.number, ids, status, reason)
        for sid in ids:
            self.pending.popleft()
            self.ui.chat_steer_status(self.number, sid, status, reason)

    def defer(self, attach_uuid=None):
        # A confirmed late Claude command already exists on this host.
        if not attach_uuid:
            self.in_flight = ()
        self.late = True
        self.attach_uuid = attach_uuid

    def finish(self, outcome):
        self.close()
        promote = self.chat and outcome == "replied" and not self.cancelled()
        if promote:
            self.accept()
        else:
            for steer_id, _ in self.inbox:
                self.refuse(steer_id, "turn_ended")
            self.inbox.clear()
        promote = promote and not self.cancelled()
        for request_id in list(self.batches):
            self.resolve_batch(request_id, "unknown", "The provider did not confirm delivery.")
        if self.in_flight and not (promote and self.attach_uuid):
            self.resolve("unknown", "The provider did not confirm delivery.")
        if not promote and self.pending:
            reason = {"failed": "The turn failed.", "completed": "The turn ended before delivery."}
            self._finish_messages(tuple(sid for sid, _ in self.pending), "not_sent",
                                  reason.get(outcome, "The turn stopped."))
        return bool(self.pending)
