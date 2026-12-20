"""The durable store: every chunk is saved before it is sent and removed once Solvimon took it, so an outage longer than
the retries, or a restart during one, loses nothing."""
import json
from pathlib import Path

import pytest

from solvimon_llm_metering import FileStore, SolvimonUsage

ROOT = Path(__file__).resolve().parents[2]
REAL = next(c for c in json.loads((ROOT / "test/fixtures/providers.json").read_text())["cases"] if c["api"] == "openrouter")["response"]


class Flaky:
    """A Solvimon that is down (network error or 503) until up is set; it knows the customer "acme" only."""

    def __init__(self, down="network"):
        self.down, self.up, self.stored, self.calls = down, False, [], []

    def __call__(self, url, headers, body):
        events = json.loads(body)["meter_datas"]
        self.calls.append(len(events))
        if not self.up:
            if self.down == "network":
                raise OSError("connection refused")
            return 503, "upstream unavailable", {"X-Request-Id": "req-123"}
        bad = next((n for n, e in enumerate(events) if e["customer_reference"] != "acme"), None)
        if bad is not None:
            return 404, json.dumps({"type": "INVALID_REQUEST", "code": "RESOURCE_NOT_FOUND", "resource_type": "CUSTOMER",
                                    "resource_id": f"meter_datas.{bad}.customer_reference"})
        self.stored.extend(events)
        return 200, "{}"


def make(post, store, errors=None):
    u = SolvimonUsage("k", "test", post=post, store=store, max_retries=2, sleep=lambda s: None, retry_stored_interval=0, flush_at=1000,
                      on_error=(errors.append if errors is not None else lambda e: None))
    if u._resender:
        u._resender.join()  # the resend on start
    return u


def track(u, n, customer="acme"):
    per = 0
    for i in range(n):
        per = u.track({**REAL, "id": f"gen-{customer}-{i}"}, customer=customer)
    return per * n


def files(d):
    return [p for p in Path(d).iterdir() if p.suffix == ".json"]


def test_an_outage_keeps_the_batches_and_spends_the_retries_once_per_flush(tmp_path):
    errors, post = [], Flaky()
    u = make(post, FileStore(str(tmp_path)), errors)
    total = track(u, 20)
    assert total > 50
    u.flush()
    assert post.calls == [50, 50, 50]  # the first chunk and its 2 retries; the rest is not tried
    assert len(files(tmp_path)) == 2
    assert len(errors) == 1 and errors[0].stored and errors[0].count == total
    assert "network error: connection refused;" in str(errors[0])

    assert u.resend_stored() == 0  # still down: one try, nothing lost
    assert len(files(tmp_path)) == 2

    more = track(u, 1)  # a flush while something is kept: one try, no retries
    u.flush()
    assert post.calls == [50, 50, 50, 50, more]
    assert len(files(tmp_path)) == 3

    post.up = True
    assert u.resend_stored() == total + more
    assert len(post.stored) == total + more and files(tmp_path) == []


def test_a_restart_sends_what_the_last_run_left(tmp_path):
    post = Flaky()
    first = make(post, FileStore(str(tmp_path)))
    total = track(first, 2)
    first.shutdown()
    assert len(files(tmp_path)) == 1

    post.up = True
    make(post, FileStore(str(tmp_path)))  # resends on start
    assert len(post.stored) == total and files(tmp_path) == []


def test_the_next_good_flush_also_sends_what_was_kept(tmp_path):
    post = Flaky()
    u = make(post, FileStore(str(tmp_path)))
    kept = track(u, 2)
    u.flush()
    post.up = True
    new = track(u, 1)
    u.flush()
    assert len(post.stored) == kept + new and files(tmp_path) == []


def test_each_chunk_is_saved_before_it_is_sent_and_removed_after():
    log = []

    class Store:
        def save(self, events):
            log.append(f"save {len(events)}")
            return "b1"

        def list(self):
            return []

        def remove(self, batch_id):
            log.append(f"remove {batch_id}")

    post = Flaky()
    post.up = True

    def logged(url, headers, body):
        log.append("send")
        return post(url, headers, body)

    u = make(logged, Store())
    n = track(u, 1)
    u.flush()
    assert log == [f"save {n}", "send", "remove b1"]


def test_events_refused_for_good_are_not_kept(tmp_path):
    errors, post = [], Flaky()
    post.up = True
    u = make(post, FileStore(str(tmp_path)), errors)
    track(u, 1, "ghost")
    u.flush()
    assert files(tmp_path) == []
    assert len(errors) == 1 and str(errors[0]).startswith("Solvimon 404")


def test_a_store_that_cannot_save_does_not_stop_the_send():
    class Broken:
        def save(self, events):
            raise OSError("disk full")

        def list(self):
            return []

        def remove(self, batch_id):
            pass

    errors, post = [], Flaky()
    post.up = True
    u = make(post, Broken(), errors)
    n = track(u, 1)
    u.flush()
    assert len(post.stored) == n
    assert f"could not save {n} events: disk full" in str(errors[0])


def test_errors_carry_the_request_id_and_without_a_store_the_events_go_to_on_error():
    errors, post = [], Flaky(down="503")
    u = make(post, None, errors)
    n = track(u, 1)
    u.flush()
    assert len(errors) == 1
    assert str(errors[0]).startswith("Solvimon 503 (X-Request-Id req-123): upstream unavailable")
    assert len(errors[0].events) == n


def test_a_store_without_the_three_methods_is_a_setup_error():
    class Half:
        def save(self, events):
            return "x"

    with pytest.raises(ValueError, match="store.list"):
        SolvimonUsage("k", "test", store=Half())
