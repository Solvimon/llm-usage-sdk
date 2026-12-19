"""Cloudflare AI Gateway: live tracking (real openai / anthropic clients, responses captured from a real gateway)
and backfill_cloudflare (that gateway's real log entries) must name every call alike."""
import asyncio
import json
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import anthropic
import httpx
import httpx2
import openai

from solvimon_llm_metering import (SolvimonUsage, backfill_cloudflare, cloudflare_gateway, cloudflare_slug,
                                customer_of_log, gateway_response, log_to_generation, with_solvimon)

ROOT = Path(__file__).resolve().parents[2]
FX = json.loads((ROOT / "test/fixtures/cloudflare.json").read_text())
GW = "https://gateway.ai.cloudflare.com/v1/acct1/zz-gw"


class Sink:
    def __init__(self, **kw):
        self.posts, self.errors = [], []

        def post(url, headers, body):
            self.posts.append(json.loads(body))
            return 200, ""
        self.usage = SolvimonUsage("sk", "test", post=post, on_error=self.errors.append, **kw)

    def events(self):
        self.usage.flush()
        return [e for p in self.posts for e in p["meter_datas"]]


def by_type(events):
    return {e["meter_properties"][3]["value"]: int(e["meter_values"][0]["number"]) for e in events}


def gateway(replies, hx=httpx):
    seen = []
    state = {"i": 0}

    def handle(request):
        seen.append(request)
        r = replies[state["i"] % len(replies)]
        state["i"] += 1
        return hx.Response(200, json=r["response"], headers=r["headers"])
    handle.seen = seen
    return handle


def test_urls_and_models():
    assert cloudflare_gateway(f"{GW}/openai") == {"account": "acct1", "gateway": "zz-gw", "provider": "openai"}
    assert cloudflare_gateway(f"{GW}/compat")["provider"] is None
    assert cloudflare_gateway("https://api.cloudflare.com/client/v4/accounts/acct1/ai/v1")["account"] == "acct1"
    assert cloudflare_gateway("https://api.openai.com/v1") is None
    assert cloudflare_slug("workers-ai", "@cf/openai/gpt-oss-20b") == "openai/gpt-oss-20b"
    assert cloudflare_slug(None, "google-vertex-ai/google/gemini-2.5-pro") == "google/gemini-2.5-pro"
    assert cloudflare_slug("anthropic", "claude-sonnet-5-5") == "anthropic/claude-sonnet-5-5"
    assert cloudflare_slug(None, "@cf/deepseek-ai/deepseek-v4.1-flash-1214") == "deepseek/deepseek-v4.1-flash-1214"
    assert cloudflare_slug("workers-ai", "@cf/ibm-granite/granite-4.0-h-micro") is None
    assert gateway_response(httpx.Headers(FX["calls"][1]["headers"])) == {"log_id": FX["calls"][1]["headers"]["cf-aig-log-id"], "cached": True}
    assert customer_of_log({"metadata": '{"solvimon_customer":"acme"}'}) == "acme"
    assert customer_of_log(FX["logs"][2]) == "zz-probe"


def test_live_openai_log_ids_cache_hits_and_metadata():
    sink = Sink()
    h = gateway(FX["calls"])
    client = with_solvimon(openai.OpenAI(api_key="x", base_url=f"{GW}/compat", default_headers={"cf-aig-metadata": '{"team":"search"}'},
                                         http_client=httpx.Client(transport=httpx.MockTransport(h))), usage=sink.usage)
    for c in FX["calls"]:
        r = client.chat.completions.create(model=f"workers-ai/{c['response']['model']}", messages=[], user="acme")
        assert r.choices[0].message.content == c["response"]["choices"][0]["message"]["content"]  # caller still gets the parsed object
    events = sink.events()
    lid = FX["calls"][2]["headers"]["cf-aig-log-id"]
    assert sorted(e["reference"] for e in events) == [f"cf-{lid}-input", f"cf-{lid}-output"]
    assert by_type(events) == {"Input": 79, "Output": 75}
    assert events[0]["meter_properties"][0]["value"] == "openai"
    assert json.loads(h.seen[0].headers["cf-aig-metadata"]) == {"team": "search", "solvimon_customer": "acme"}
    assert len(sink.errors) == 2  # granite: no maker on the cards; gpt-oss-20b: not on the openai card, sent anyway
    assert log_to_generation(FX["logs"][4], FX["calls"][2]["response"])["generation"]["reference"] == f"cf-{lid}"


def test_live_openai_stream_and_async():
    sink = Sink()
    chunks = [
        {"id": "s1", "object": "chat.completion.chunk", "created": 1797678877, "model": "@cf/openai/gpt-oss-20b", "choices": [{"index": 0, "delta": {"content": "Hi"}}]},
        {"id": "s1", "object": "chat.completion.chunk", "created": 1797678877, "model": "@cf/openai/gpt-oss-20b", "choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 2}},
    ]
    body = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"

    def handle(request):
        return httpx.Response(200, text=body, headers={"content-type": "text/event-stream", "cf-aig-log-id": "01a2-stream", "cf-aig-cache-status": "MISS"})
    client = with_solvimon(openai.OpenAI(api_key="x", base_url=f"{GW}/workers-ai/v1", http_client=httpx.Client(transport=httpx.MockTransport(handle))),
                           usage=sink.usage, customer="acme")
    text = "".join(ch.choices[0].delta.content or "" for ch in client.chat.completions.create(model="@cf/openai/gpt-oss-20b", messages=[], stream=True) if ch.choices)
    assert text == "Hi"
    assert {e["reference"] for e in sink.events()} == {"cf-01a2-stream-input", "cf-01a2-stream-output"}

    sink2 = Sink()
    aclient = with_solvimon(openai.AsyncOpenAI(api_key="x", base_url=f"{GW}/compat", http_client=httpx.AsyncClient(transport=httpx.MockTransport(gateway([FX["calls"][2]])))),
                            usage=sink2.usage, customer="acme")
    r = asyncio.run(aclient.chat.completions.create(model="workers-ai/@cf/openai/gpt-oss-20b", messages=[]))
    assert r.usage.prompt_tokens == 79
    assert by_type(sink2.events()) == {"Input": 79, "Output": 75}


def test_live_anthropic_matches_the_log():
    msg = {"id": "msg_cf1", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5-20261001", "content": [{"type": "text", "text": "Hi"}],
           "stop_reason": "end_turn", "usage": {"input_tokens": 9, "output_tokens": 5, "cache_creation_input_tokens": 3429, "cache_read_input_tokens": 0}}
    sink = Sink()
    h = gateway([{"headers": {"cf-aig-log-id": "01a2-anth", "cf-aig-cache-status": "MISS"}, "response": msg}], httpx2)
    client = with_solvimon(anthropic.Anthropic(api_key="x", base_url=f"{GW}/anthropic", http_client=httpx2.Client(transport=httpx2.MockTransport(h))),
                           usage=sink.usage)
    r = client.messages.create(model="claude-sonnet-5-5", max_tokens=10, messages=[], metadata={"user_id": "acme"})
    assert r.content[0].text == "Hi"
    events = sink.events()
    assert by_type(events) == {"Input": 9, "Cache Write": 3429, "Output": 5}
    assert all(e["reference"].startswith("cf-01a2-anth-") for e in events)
    assert json.loads(h.seen[0].headers["cf-aig-metadata"])["solvimon_customer"] == "acme"
    log = {"id": "01a2-anth", "created_at": "2026-12-19T11:14:35.929Z", "provider": "anthropic", "model": "claude-sonnet-5-5-20261001",
           "success": True, "cached": False, "tokens_in": 9, "tokens_out": 5, "usage_metadata": {"input_cache_creation_tokens": 3429}}
    g = log_to_generation(log)["generation"]
    assert g["reference"] == "cf-01a2-anth"
    assert {k: v for k, v in g["types"].items() if v} == {"Input": 9, "Cache Write": 3429, "Output": 5}


def test_logs_gemini_cached_failed():
    gem = {"id": "g1", "created_at": "2026-12-19T10:00:00.000Z", "provider": "google-ai-studio", "model": "gemini-2.5-flash", "success": True,
           "cached": False, "tokens_in": 9, "tokens_out": 21, "usage_metadata": {"reasoningTokens": 852}}
    g = log_to_generation(gem)["generation"]
    assert (g["provider"], g["model"]) == ("google", "gemini-2.5-flash")
    assert {k: v for k, v in g["types"].items() if v} == {"Input": 9, "Output": 21, "Reasoning": 852}
    assert log_to_generation(FX["logs"][3]) == {"skip": "cached"}
    assert log_to_generation(FX["logs"][0]) == {"skip": "failed"}


def cloudflare_api(logs, bodies=None):
    seen = []

    def get(url, headers):
        u = urlparse(url)
        seen.append((u.path, headers.get("Authorization"), headers.get("User-Agent")))
        if u.path.endswith("/response"):
            lid = u.path.split("/")[-2]
            return (200, json.dumps(bodies[lid])) if bodies and lid in bodies else (404, "{}")
        q = parse_qs(u.query)
        filters = json.loads(q["filters"][0])

        def ok(l):
            for f in filters:
                v, x = l.get(f["key"]), f["value"][0]
                if f["operator"] == "gt" and not v > x or f["operator"] == "lt" and not v < x or f["operator"] == "eq" and v != x:
                    return False
            return True
        result = sorted((l for l in logs if ok(l)), key=lambda l: l["created_at"])[: int(q["per_page"][0])]
        return 200, json.dumps({"success": True, "result": result})
    get.seen = seen
    return get


def test_backfill_real_logs_and_resume():
    sink = Sink()
    api = cloudflare_api(FX["logs"], {FX["logs"][4]["id"]: FX["calls"][2]["response"]})
    out = backfill_cloudflare(account_id="acct1", gateway_id="zz-gw", api_token="cf-token", usage=sink.usage, get=api,
                              since="2026-12-19T00:00:00Z", until="2026-12-20T00:00:00Z")
    assert (out["logs"], out["tracked"], out["skipped"]["unmapped"]) == (2, 1, 1)
    assert out["cursor"] == FX["logs"][4]["created_at"]
    lid = FX["logs"][4]["id"]
    events = sink.events()
    assert sorted(e["reference"] for e in events) == [f"cf-{lid}-input", f"cf-{lid}-output"]
    assert events[0]["customer_reference"] == "zz-probe"
    assert events[0]["timestamp"] == "2026-12-19T11:14:36Z"
    assert api.seen[0][1:] == ("Bearer cf-token", "solvimon-llm-metering")
    again = backfill_cloudflare(account_id="acct1", gateway_id="zz-gw", api_token="t", usage=sink.usage, get=api,
                                since=out["cursor"], until="2026-12-20T00:00:00Z")
    assert again["logs"] == 0


def test_backfill_pages_and_shared_milliseconds():
    logs = [{"id": f"L{i:03d}", "created_at": f"2026-12-19T10:00:{i // 2:02d}.000Z", "provider": "openai", "model": "gpt-5.5",
             "success": True, "cached": False, "tokens_in": 10, "tokens_out": 2, "metadata": {"solvimon_customer": "acme"}} for i in range(120)]
    sink = Sink(flush_at=1000)
    out = backfill_cloudflare(account_id="a", gateway_id="g", api_token="t", usage=sink.usage, get=cloudflare_api(logs), bodies=False,
                              since="2026-12-19T00:00:00Z", until="2026-12-20T00:00:00Z")
    assert out["logs"] == 120
    assert len({e["reference"] for e in sink.events()}) == 240
