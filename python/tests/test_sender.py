"""The sender: batching, retries, dropping 4xx, background flush."""
import json
import threading
import time
from pathlib import Path

import pytest

from solvimon_openrouter import SolvimonError, SolvimonUsage

ROOT = Path(__file__).resolve().parents[2]
REAL = next(c for c in json.loads((ROOT / "test/fixtures/providers.json").read_text())["cases"] if c["api"] == "openrouter")["response"]


def poster(statuses):
    calls = []

    def post(url, headers, body):
        calls.append({"url": url, "key": headers["X-API-KEY"], "body": json.loads(body)})
        s = statuses.pop(0) if statuses else 200
        if s == "raise":
            raise OSError("connection reset")
        return s, "nope"
    post.calls = calls
    return post


def test_retries_5xx_and_network_errors_then_sends_one_batch():
    errors, post = [], poster([503, "raise", 200])
    u = SolvimonUsage("k", "test", post=post, on_error=errors.append, max_retries=3, sleep=lambda s: None)
    u.track(REAL, customer="c")
    u.track({**REAL, "id": "gen-2"}, customer="c")
    u.flush()
    assert len(post.calls) == 3
    assert post.calls[2]["url"] == "https://test.api.solvimon.com/v1/events/ingest-list"
    assert post.calls[2]["key"] == "k"
    assert len(post.calls[2]["body"]["meter_datas"]) == 6
    assert errors == []


def test_4xx_is_dropped_and_reported_with_its_events():
    errors, post = [], poster([400])
    u = SolvimonUsage("k", "live", post=post, on_error=errors.append, sleep=lambda s: None)
    u.track(REAL, customer="c")
    u.flush()
    assert len(post.calls) == 1 and post.calls[0]["url"] == "https://api.solvimon.com/v1/events/ingest-list"
    assert isinstance(errors[0], SolvimonError) and len(errors[0].events) == 3


def test_background_timer_sends_without_flush():
    post = poster([])
    u = SolvimonUsage("k", "test", post=post, flush_interval=0.05)
    u.track(REAL, customer="c")
    for _ in range(100):
        if post.calls:
            break
        time.sleep(0.01)
    assert len(post.calls) == 1


def test_flush_at_sends_from_a_thread():
    post = poster([])
    u = SolvimonUsage("k", "test", post=post, flush_at=3, flush_interval=60)
    u.track(REAL, customer="c")
    for _ in range(100):
        if post.calls:
            break
        time.sleep(0.01)
    assert len(post.calls) == 1


def test_environment_is_required_and_track_never_raises():
    with pytest.raises(ValueError):
        SolvimonUsage("k")
    errors = []
    u = SolvimonUsage("k", "test", post=poster([]), on_error=errors.append)
    assert u.track(object(), customer="c") == 0
    assert u.track(REAL) == 0 and "no customer" in str(errors[-1])
