"""A durable buffer for usage that could not reach Solvimon.

SolvimonUsage saves a batch here when Solvimon stays unreachable (network error, 429, 5xx) after its retries, and sends
it again later, so an outage longer than the retries, or a restart during one, loses nothing.

Any object with these three methods works as a store:

- ``save(events)``: keep one batch (a list of at most 50 ingest events)
- ``list()``: every kept batch, oldest first, as ``[{"id": ..., "events": [...]}]``
- ``remove(id)``: forget a batch once Solvimon took it (or refused it for good)

FileStore is the one that ships: one JSON file per batch in a folder.
"""
import json
import os
import secrets
import threading
import time


class FileStore:
    """Keep failed batches as JSON files in a folder (created when needed).

    Each file is written under a temporary name and then renamed, so a crash never leaves half a batch. Several
    processes may share a folder: a batch two of them send is stored once by Solvimon, because every event carries a
    fixed reference.
    """

    def __init__(self, directory: str, *, _rejected: bool = True):
        if not directory:
            raise ValueError("FileStore: a folder is required")
        self.directory = directory
        os.makedirs(directory, exist_ok=True)
        self._has_rejected = _rejected
        self._rejected = None

    @property
    def rejected(self) -> "FileStore":
        """Where SolvimonUsage keeps the events Solvimon refused, to send them again later: <directory>/rejected."""
        if not self._has_rejected:
            raise AttributeError("rejected")
        if self._rejected is None:
            self._rejected = FileStore(os.path.join(self.directory, "rejected"), _rejected=False)
        return self._rejected

    def save(self, events: list) -> str:
        batch_id = f"{int(time.time() * 1000):015d}-{secrets.token_hex(4)}"
        tmp = os.path.join(self.directory, f".{batch_id}.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(events, f)
        os.replace(tmp, os.path.join(self.directory, f"{batch_id}.json"))
        return batch_id

    def list(self) -> list:
        out = []
        names = sorted(n for n in os.listdir(self.directory) if n.endswith(".json") and not n.startswith("."))
        for name in names:
            try:
                with open(os.path.join(self.directory, name), encoding="utf-8") as f:
                    out.append({"id": name[:-5], "events": json.load(f)})
            except (OSError, ValueError):
                pass  # removed by another process meanwhile, or not ours: skip it
        return out

    def remove(self, batch_id: str) -> None:
        try:
            os.remove(os.path.join(self.directory, f"{batch_id}.json"))
        except FileNotFoundError:
            pass


class MemoryStore:
    """Keep batches in memory, at most max_events events: when a batch goes over, the oldest batches go first and
    on_evict gets their events. Lost on a restart: the default rejected store without a FileStore."""

    def __init__(self, max_events: int = 10000, on_evict=None):
        self.max_events = max_events
        self._on_evict = on_evict or (lambda events: None)
        self._batches: dict = {}
        self._n = 0
        self._count = 0
        self._lock = threading.Lock()

    def save(self, events: list) -> str:
        evicted = []
        with self._lock:
            self._n += 1
            batch_id = str(self._n)
            self._batches[batch_id] = list(events)
            self._count += len(events)
            while self._count > self.max_events and len(self._batches) > 1:
                oldest = next(iter(self._batches))
                gone = self._batches.pop(oldest)
                self._count -= len(gone)
                evicted.append(gone)
        for gone in evicted:
            self._on_evict(gone)
        return batch_id

    def list(self) -> list:
        with self._lock:
            return [{"id": k, "events": list(v)} for k, v in self._batches.items()]

    def remove(self, batch_id: str) -> None:
        with self._lock:
            gone = self._batches.pop(batch_id, None)
            if gone is not None:
                self._count -= len(gone)
