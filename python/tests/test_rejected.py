"""0.13.0: refused events wait and are sent again, a model new on the rate cards is renamed from the meter's own list,
and stream_options is only added where the endpoint takes it. Mirrors test/rejected.test.js."""
import json
import os

import httpx
import openai

from solvimon_llm_metering import FileStore, MemoryStore, SolvimonUsage, with_solvimon
from test_meter import FakeSolvimon


def make(fake, **kw):
    errors = []
    u = SolvimonUsage("k", "test", request=fake, sleep=lambda s: None, flush_at=1000, on_error=errors.append,
                      on_meter_change=lambda m: None, **kw)
    return u, errors


def call(u, customer="acme", reference="r1"):
    u.track_event("api_calls", customer=customer, reference=reference, values={"calls": 1})


def add_api_calls(fake):
    fake.vals["calls"] = {"id": "v_calls", "reference": "calls", "type": "NUMBER"}
    fake.meters["api_calls"] = {"id": "m_api", "reference": "api_calls", "meter_properties": [], "meter_values": [{"id": "v_calls"}]}


def managed(fake, models):
    ids = [fake.add_prop({"id": f"p_{r}", "reference": r, "type": "STRING"})["id"]
           for r in ("llm_provider", "llm_service_tier", "llm_token_type", "llm_prompt_tokens")]
    model = fake.add_prop({"id": "p_llm_model", "reference": "llm_model", "type": "ENUM", "enum_values": list(models)})
    ids.append(model["id"])
    fake.vals["llm_tokens"] = {"id": "v_tokens", "reference": "llm_tokens", "type": "NUMBER"}
    fake.meters["llm_token_usage"] = {"id": "m_managed", "reference": "llm_token_usage",
                                      "meter_properties": [{"id": i} for i in ids], "meter_values": [{"id": "v_tokens"}]}
    return model


def test_refused_event_waits_in_memory_and_is_billed_once_fixed():
    fake = FakeSolvimon()
    u, errors = make(fake)
    call(u)
    u.flush()
    assert len(errors) == 1 and errors[0].rejected
    assert "wait in the rejected store" in str(errors[0])
    assert len(u.rejected()) == 1

    assert u.resend_rejected() == 0  # still refused: kept, and on_error is not told again
    assert len(errors) == 1
    assert len(u.rejected()) == 1

    add_api_calls(fake)
    assert u.resend_rejected() == 1
    assert [e["reference"] for e in fake.stored] == ["r1"]
    assert u.rejected() == []
    u.shutdown()


def test_rejected_store_false_drops_as_before():
    fake = FakeSolvimon()
    u, errors = make(fake, rejected_store=False)
    call(u)
    u.flush()
    assert errors[0].rejected is False and len(errors[0].events) == 1
    assert u.rejected() == [] and u.resend_rejected() == 0


def test_file_store_keeps_refused_events_across_a_restart(tmp_path):
    fake = FakeSolvimon()
    first, _ = make(fake, store=FileStore(str(tmp_path)), retry_rejected_interval=0)
    call(first)
    first.flush()
    first.shutdown()
    assert len([n for n in os.listdir(tmp_path / "rejected") if n.endswith(".json")]) == 1
    assert not [n for n in os.listdir(tmp_path) if n.endswith(".json")]  # not in the outage store

    add_api_calls(fake)
    second, _ = make(fake, store=FileStore(str(tmp_path)), retry_rejected_interval=0)
    assert second.resend_rejected() == 1
    assert [e["reference"] for e in fake.stored] == ["r1"]
    assert not [n for n in os.listdir(tmp_path / "rejected") if n.endswith(".json")]
    second.shutdown()


def test_clear_rejected_and_memory_store_eviction():
    fake = FakeSolvimon()
    u, _ = make(fake)
    call(u, "a", "r1")
    call(u, "b", "r2")
    u.flush()
    assert u.clear_rejected() == 2 and u.rejected() == []

    evicted = []
    s = MemoryStore(3, evicted.extend)
    s.save([1, 2])
    s.save([3, 4])
    assert evicted == [1, 2]
    assert [b["events"] for b in s.list()] == [[3, 4]]


def test_dated_model_new_on_the_cards_is_renamed_from_the_meter_list():
    fake = FakeSolvimon()
    managed(fake, ["claude-kappa-9"])
    u, errors = make(fake)
    u.track({"id": "msg_1", "model": "claude-kappa-9-20270101", "usage": {"input_tokens": 10, "output_tokens": 5}},
            api="anthropic", customer="acme")
    u.flush()
    assert [e for e in errors if getattr(e, "events", None)] == []
    models = {p["value"] for e in fake.stored for p in e["meter_properties"] if p["reference"] == "llm_model"}
    assert models == {"claude-kappa-9"}
    assert [c for c in fake.calls if c[0] == "GET"] == [("GET", "meter-properties/llm_model", None)]
    assert not [c for c in fake.calls if c[0] != "GET" and c[1] != "events/ingest-list"]  # read only
    u.shutdown()


def test_model_not_on_the_meter_waits_until_added():
    fake = FakeSolvimon()
    model = managed(fake, ["claude-kappa-9"])
    u, errors = make(fake)
    u.track({"id": "msg_3", "model": "claude-omicron-1", "usage": {"input_tokens": 10, "output_tokens": 5}},
            api="anthropic", customer="acme")
    u.flush()
    assert len([e for e in errors if getattr(e, "rejected", False)]) == 1
    assert fake.stored == []
    model["enum_values"].append("claude-omicron-1")
    assert u.resend_rejected() == 2
    assert len(fake.stored) == 2
    u.shutdown()


def stream(base_url, **kw):
    seen = []
    params = kw.pop("params", {})

    def handle(request):
        body = json.loads(request.content)
        seen.append(body)
        chunks = [{"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "gpt-5.4",
                   "choices": [{"index": 0, "delta": {"content": "hi"}}]}]
        if (body.get("stream_options") or {}).get("include_usage"):
            chunks.append({"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "gpt-5.4", "choices": [],
                           "usage": {"prompt_tokens": 3, "completion_tokens": 2}})
        text = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
        return httpx.Response(200, text=text, headers={"content-type": "text/event-stream"})

    errors = []
    usage = SolvimonUsage("k", "test", request=FakeSolvimon(), on_error=errors.append)
    client = with_solvimon(openai.OpenAI(api_key="x", base_url=base_url, http_client=httpx.Client(transport=httpx.MockTransport(handle))),
                           usage=usage, provider="openai", customer="acme", **kw)
    for _ in client.chat.completions.create(model="gpt-5.4", messages=[], stream=True, **params):
        pass
    usage.shutdown()
    return seen[0], errors


def test_stream_options_only_where_known_to_work():
    for url in ("https://api.openai.com/v1", "https://x.openai.azure.com/openai", "https://openrouter.ai/api/v1",
                "https://dbc-1.cloud.databricks.com/serving-endpoints", "https://gateway.ai.cloudflare.com/v1/a/g/openai"):
        assert stream(url)[0]["stream_options"] == {"include_usage": True}, url
    sent, errors = stream("https://api.mistral.ai/v1")
    assert "stream_options" not in sent
    assert "ended without usage" in str(errors[0]) and "stream_usage=True" in str(errors[0])
    assert stream("https://api.mistral.ai/v1", stream_usage=True)[0]["stream_options"] == {"include_usage": True}
    assert "stream_options" not in stream("https://api.openai.com/v1", stream_usage=False)[0]
    own = stream("https://api.openai.com/v1", params={"stream_options": {"include_usage": False}})[0]
    assert own["stream_options"] == {"include_usage": False}
