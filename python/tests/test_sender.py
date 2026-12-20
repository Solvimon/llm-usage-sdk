"""The sender: batching, retries, dropping 4xx, background flush."""
import json
import threading
import time
from pathlib import Path

import pytest

from solvimon_llm_metering import SolvimonError, SolvimonUsage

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


# A fake Solvimon that answers like the real API (error bodies copied from the test sandbox, 2026-12-19): a request
# is refused whole when one event is bad, and the error names that event.
class FakeSolvimon:
    def __init__(self, customers=(), token_types=("Input", "Output", "Reasoning"), create_status=None):
        self.known, self.token_types, self.create_status = set(customers), token_types, create_status
        self.stored, self.calls = [], []

    def __call__(self, url, headers, body):
        body = json.loads(body)
        self.calls.append({"url": url, "body": body})
        if url.endswith("/customers"):
            if self.create_status:
                return self.create_status, '{"message":"missing permission CUSTOMER.CREATE"}'
            if body["reference"] in self.known:
                return 400, '{"type": "INVALID_REQUEST", "code": "INVALID_FIELD", "field": "reference", "message": "reference already in use"}'
            self.known.add(body["reference"])
            return 201, ""
        for n, e in enumerate(body["meter_datas"]):
            if e["customer_reference"] not in self.known:
                return 404, json.dumps({"type": "INVALID_REQUEST", "code": "RESOURCE_NOT_FOUND", "field": e["customer_reference"],
                                        "resource_id": f"meter_datas.{n}.customer_reference", "resource_type": "CUSTOMER"})
            t = next(p["value"] for p in e["meter_properties"] if p["reference"] == "llm_token_type")
            if t not in self.token_types:
                return 400, json.dumps({"type": "INVALID_REQUEST", "code": "INVALID_FIELD",
                                        "field": f"meter_datas.{n}..meter_properties.3.value",
                                        # like the real API, which lists every allowed value: over 10 KB for llm_model
                                        "message": f"provided value ({t}) is not in the list of possible ENUMs defined in the "
                                                   f"meter property. Choose from the following ENUMs: {', '.join(['m'] * 6000)}"})
        self.stored.extend(body["meter_datas"])
        return 200, ""

    def creates(self):
        return [c for c in self.calls if c["url"].endswith("/customers")]


def test_unknown_customer_no_longer_sinks_the_other_customers_events():
    errors, api = [], FakeSolvimon(customers=["acme"])
    u = SolvimonUsage("k", "test", post=api, on_error=errors.append)
    u.track(REAL, customer="acme")
    u.track({**REAL, "id": "gen-2"}, customer="ghost")
    u.track({**REAL, "id": "gen-3"}, customer="ghost")
    u.flush()
    assert len(api.stored) == 3 and all(e["customer_reference"] == "acme" for e in api.stored)
    assert len(errors) == 1 and len(errors[0].events) == 6 and str(errors[0]).startswith("Solvimon 404")
    assert api.creates() == []


def test_unknown_property_value_drops_only_that_event():
    errors, api = [], FakeSolvimon(customers=["acme"], token_types=("Input", "Output"))
    u = SolvimonUsage("k", "test", post=api, on_error=errors.append)
    u.track(REAL, customer="acme")
    u.flush()
    assert sorted(e["meter_properties"][3]["value"] for e in api.stored) == ["Input", "Output"]
    assert [[e["meter_properties"][3]["value"] for e in err.events] for err in errors] == [["Reasoning"]]


def test_create_customer_true_creates_an_active_processing_only_customer_once():
    errors, api = [], FakeSolvimon(customers=["acme"])
    u = SolvimonUsage("k", "live", post=api, create_customer=True, on_error=errors.append)
    u.track(REAL, customer="ghost")
    u.track({**REAL, "id": "gen-2"}, customer="acme")
    u.flush()
    u.track({**REAL, "id": "gen-3"}, customer="ghost")
    u.flush()
    assert errors == [] and len(api.stored) == 9
    assert [c["url"] for c in api.creates()] == ["https://api.solvimon.com/v1/customers"]
    assert api.creates()[0]["body"] == {"reference": "ghost", "type": "ORGANIZATION", "status": "ACTIVE",
                                        "roles": ["PROCESSING_ONLY"], "organization": {"legal_name": "ghost"}}


def test_create_customer_function_body_own_creation_or_no():
    errors, api, seen = [], FakeSolvimon(), []

    def create(reference):
        seen.append(reference)
        if reference == "acme":
            return {"type": "INDIVIDUAL", "individual": {"name": "Acme"}, "reference": "ignored"}
        if reference == "self":
            api.known.add("self")
            return True
        if reference == "billed":
            return {"type": "ORGANIZATION", "organization": {"legal_name": "B"}, "roles": ["DEFAULT"]}
        return None

    u = SolvimonUsage("k", "test", post=api, create_customer=create, on_error=errors.append)
    u.track(REAL, customer="acme")
    u.track({**REAL, "id": "gen-2"}, customer="self")
    u.track({**REAL, "id": "gen-3"}, customer="nope")
    u.track({**REAL, "id": "gen-4"}, customer="billed")
    u.flush()
    assert sorted(seen) == ["acme", "billed", "nope", "self"]
    assert next(c for c in api.creates() if c["body"]["reference"] == "billed")["body"]["roles"] == ["DEFAULT"]
    assert api.creates()[0]["body"] == {"status": "ACTIVE", "roles": ["PROCESSING_ONLY"], "type": "INDIVIDUAL",
                                        "individual": {"name": "Acme"}, "reference": "acme"}
    assert {e["customer_reference"] for e in api.stored} == {"acme", "billed", "self"}
    assert len(errors) == 1 and all(e["customer_reference"] == "nope" for e in errors[0].events)


def test_customer_that_cannot_be_created_is_reported_once():
    errors, api = [], FakeSolvimon(create_status=403)
    u = SolvimonUsage("k", "test", post=api, create_customer=True, on_error=errors.append)
    u.track(REAL, customer="ghost")
    u.flush()
    u.track({**REAL, "id": "gen-2"}, customer="ghost")
    u.flush()
    assert api.stored == []
    assert len([e for e in errors if "could not create customer ghost: 403" in str(e)]) == 1
    assert len([e for e in errors if e.events]) == 2


def test_customer_still_not_found_after_creating_is_not_resent_in_a_loop():
    errors, api = [], FakeSolvimon()

    def post(url, headers, body):
        return (201, "") if url.endswith("/customers") else api(url, headers, body)

    u = SolvimonUsage("k", "test", post=post, create_customer=True, on_error=errors.append)
    u.track(REAL, customer="ghost")
    u.flush()
    assert len(api.calls) == 2 and len(errors) == 1 and len(errors[0].events) == 3


def test_customer_created_meanwhile_by_another_process_is_not_reported():
    errors, api = [], FakeSolvimon()

    def post(url, headers, body):
        if url.endswith("/customers"):
            api.known.add(json.loads(body)["reference"])  # someone else was first
        return api(url, headers, body)

    u = SolvimonUsage("k", "test", post=post, create_customer=True, on_error=errors.append)
    u.track(REAL, customer="ghost")
    u.flush()
    assert errors == [] and len(api.stored) == 3


def test_refused_property_value_drops_every_event_that_has_it_in_one_go():
    errors, api = [], FakeSolvimon(customers=["acme"], token_types=("Input", "Output"))
    u = SolvimonUsage("k", "test", post=api, on_error=errors.append)
    u.track(REAL, customer="acme")
    u.track({**REAL, "id": "gen-2"}, customer="acme")
    u.flush()
    assert len(api.calls) == 2
    assert sorted(e["meter_properties"][3]["value"] for e in api.stored) == ["Input", "Input", "Output", "Output"]
    assert len(errors) == 1 and [e["meter_properties"][3]["value"] for e in errors[0].events] == ["Reasoning", "Reasoning"]


def test_a_cut_off_error_body_still_names_the_event():
    from solvimon_llm_metering.usage import _bad_event, _error

    text = '{ "type": "INVALID_REQUEST", "code": "INVALID_FIELD", "field": "meter_datas.32..meter_properties.1.value", "message": "provided value (gpt-7) is not in the list of possible ENUMs: a, b, c'
    err = _error(text)
    assert err["field"] == "meter_datas.32..meter_properties.1.value"
    assert _bad_event(err, 38) == 32


def test_urllib_post_reads_a_long_error_body_whole(monkeypatch):
    import io
    import urllib.error
    import urllib.request

    from solvimon_llm_metering.usage import _urllib_post

    body = json.dumps({"field": "meter_datas.0..meter_properties.1.value", "message": "x" * 20000}).encode()

    def fail(req, timeout):
        raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, io.BytesIO(body))

    monkeypatch.setattr(urllib.request, "urlopen", fail)
    status, text, _ = _urllib_post("https://example.test/v1/events/ingest-list", {}, b"{}")
    assert status == 400 and json.loads(text)["field"].startswith("meter_datas.0.")


def test_batches_are_split_at_solvimons_limit_of_50_events():
    errors, post = [], poster([])
    u = SolvimonUsage("k", "test", post=post, on_error=errors.append, flush_at=1000, sleep=lambda s: None)
    for i in range(21):  # 63 events
        u.track({**REAL, "id": f"gen-{i}"}, customer="c")
    u.flush()
    assert [len(c["body"]["meter_datas"]) for c in post.calls] == [50, 13]
    assert errors == []
