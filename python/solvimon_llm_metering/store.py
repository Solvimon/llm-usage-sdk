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
import time


class FileStore:
    """Keep failed batches as JSON files in a folder (created when needed).

    Each file is written under a temporary name and then renamed, so a crash never leaves half a batch. Several
    processes may share a folder: a batch two of them send is stored once by Solvimon, because every event carries a
    fixed reference.
    """

    def __init__(self, directory: str):
        if not directory:
            raise ValueError("FileStore: a folder is required")
        self.directory = directory
        os.makedirs(directory, exist_ok=True)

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
