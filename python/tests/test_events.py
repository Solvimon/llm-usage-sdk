"""track_event: usage events for any meter, through the same queue, batches and meter setup as track().
Mirrors test/events.test.js."""
from datetime import datetime, timezone

from solvimon_llm_metering import SolvimonUsage, to_event, with_customer
from test_meter import REAL, FakeSolvimon


def make(fake, **kw):
    errors, notices = [], []
    u = SolvimonUsage("k", "test", request=fake, sleep=lambda s: None, flush_at=1000, on_error=errors.append,
                      on_meter_change=notices.append, **kw)
    return u, errors, notices


def with_api_calls(fake):
    """A platform meter api_calls with an ENUM property region (eu only) and a NUMBER value calls."""
    fake.add_prop({"id": "p_region", "reference": "region", "type": "ENUM", "enum_values": ["eu"], "status": "ACTIVE"})
    fake.vals["calls"] = {"id": "v_calls", "reference": "calls", "type": "NUMBER", "status": "ACTIVE"}
    fake.meters["api_calls"] = {"id": "m_api", "reference": "api_calls", "meter_properties": [{"id": "p_region", "required": False}],
                                "meter_values": [{"id": "v_calls", "required": False}]}


def test_to_event_shape():
    e = to_event("api_calls", "acme", reference="req-1", timestamp=1797602928,
                 properties={"endpoint": "/v1/search", "cached": True, "skip": None, "retries": 0},
                 values={"calls": 1, "bytes": "2048", "fee": {"amount": 0.25, "currency": "EUR"}})
    assert e == {
        "meter_reference": "api_calls", "customer_reference": "acme", "reference": "req-1", "timestamp": "2026-12-18T14:08:48Z",
        "meter_properties": [{"reference": "endpoint", "value": "/v1/search"}, {"reference": "cached", "value": "true"},
                             {"reference": "retries", "value": "0"}],
        "meter_values": [{"reference": "calls", "number": "1"}, {"reference": "bytes", "number": "2048"},
                         {"reference": "fee", "amount": {"quantity": "0.25", "currency": "EUR"}}],
    }
    t = datetime(2026, 12, 21, 10, 0, 0, 123000, tzinfo=timezone.utc)
    assert to_event("m", "c", values={"n": 1}, timestamp=t)["timestamp"] == "2026-12-21T10:00:00Z"
    assert to_event("m", "c", values={"n": 1}, timestamp=1797602928000)["timestamp"] == "2026-12-18T14:08:48Z"
    assert to_event("m", "c", values={"n": 1}, timestamp="2026-12-21T10:00:00.5Z")["timestamp"] == "2026-12-21T10:00:00Z"
    assert to_event("m", "c", values={"n": 1})["reference"] != to_event("m", "c", values={"n": 1})["reference"]


def test_bad_event_goes_to_on_error():
    u, errors, _ = make(FakeSolvimon())
    assert u.track_event("", customer="acme", values={"n": 1}) == 0
    assert u.track_event("llm_token_usage", customer="acme", values={"n": 1}) == 0
    assert u.track_event("api_calls", values={"calls": 1}) == 0
    assert u.track_event("api_calls", customer="acme") == 0
    assert u.track_event("api_calls", customer="acme", values={"calls": "many"}) == 0
    assert u.track_event("api_calls", customer="acme", values={"calls": True}) == 0
    assert u.track_event("api_calls", customer="acme", values={"fee": {"amount": 1}}) == 0
    assert u.track_event("api_calls", customer="acme", values={"calls": 1}, timestamp="yesterday") == 0
    assert len(errors) == 8
    assert "use track() for it" in str(errors[1])
    assert u._queue == []


def test_sent_with_track_in_the_same_batch():
    fake = FakeSolvimon()
    with_api_calls(fake)
    u, errors, _ = make(fake, meter="ai_usage")
    with with_customer("acme"):
        u.track(REAL)
        assert u.track_event("api_calls", properties={"region": "eu"}, values={"calls": 3}) == 1
    u.flush()
    assert errors == []
    assert [e["meter_reference"] for e in fake.stored][-1] == "api_calls"
    assert {e["customer_reference"] for e in fake.stored} == {"acme"}
    ingests = [b for m, p, b in fake.calls if p == "events/ingest-list"]
    assert len(ingests[-1]["meter_datas"]) == len(fake.stored)


def test_by_default_no_event_meter_is_changed():
    fake = FakeSolvimon()
    with_api_calls(fake)
    u, errors, _ = make(fake, meter="ai_usage")
    llm = u.track(REAL, customer="acme")
    u.track_event("storage", customer="acme", values={"gb": 2})
    u.track_event("api_calls", customer="acme", properties={"region": "us"}, values={"calls": 1})
    u.track_event("api_calls", customer="acme", properties={"region": "eu"}, values={"calls": 1})
    u.flush()
    assert [e["meter_reference"] for e in fake.stored] == ["ai_usage"] * llm + ["api_calls"]
    assert [[x["meter_reference"] for x in e.events] for e in errors] == [["storage"], ["api_calls"]]
    assert "storage" not in fake.meters
    assert fake.props["region"]["enum_values"] == ["eu"]
    assert all("storage" not in c and "region" not in c and "api_calls" not in c for c in fake.changes())


def test_setup_creates_a_missing_meter():
    fake = FakeSolvimon()
    u, errors, notices = make(fake, event_meters={"setup": True})
    u.track_event("storage", customer="acme", properties={"bucket": "logs"},
                  values={"gb": 2, "fee": {"amount": "0.40", "currency": "EUR"}})
    u.flush()
    assert errors == []
    assert len(fake.stored) == 1
    m = fake.meters["storage"]
    assert (len(m["meter_properties"]), len(m["meter_values"])) == (1, 2)
    assert [fake.props["bucket"]["type"], fake.vals["gb"]["type"], fake.vals["fee"]["type"]] == ["STRING", "NUMBER", "AMOUNT"]
    assert any("created meter storage" in n for n in notices)


def test_setup_and_auto_enum_extend_an_existing_meter():
    fake = FakeSolvimon()
    with_api_calls(fake)
    u, errors, _ = make(fake, event_meters={"setup": True, "auto_enum": True})
    u.track_event("api_calls", customer="acme", properties={"region": "us", "endpoint": "/v1/search"}, values={"calls": 1})
    u.track_event("api_calls", customer="acme", properties={"region": "ap"}, values={"calls": 1})
    u.flush()
    assert errors == []
    assert len(fake.stored) == 2
    assert fake.props["region"]["enum_values"] == ["eu", "us", "ap"]
    assert len(fake.meters["api_calls"]["meter_properties"]) == 2
    assert fake.props["endpoint"]["type"] == "STRING"


def test_auto_enum_alone_creates_nothing():
    fake = FakeSolvimon()
    with_api_calls(fake)
    u, errors, _ = make(fake, event_meters={"auto_enum": True})
    u.track_event("api_calls", customer="acme", properties={"region": "us"}, values={"calls": 1})
    u.track_event("storage", customer="acme", values={"gb": 1})
    u.flush()
    assert [e["meter_reference"] for e in fake.stored] == ["api_calls"]
    assert [e.events[0]["meter_reference"] for e in errors] == ["storage"]
    assert "storage" not in fake.meters
