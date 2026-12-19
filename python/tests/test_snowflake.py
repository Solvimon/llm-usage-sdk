"""Snowflake Cortex: live tracking (a real openai client against Cortex-shaped responses) and backfill_snowflake
(rows as the SQL API returns them) must name every call alike. The data is captured from a Cortex account (see the
fixture's note)."""
import json
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import anthropic
import httpx
import httpx2
import openai

from solvimon_llm_metering import (backfill_snowflake, snowflake_account, snowflake_row_to_generation, snowflake_slug,
                                split_granular, with_solvimon)
from test_cloudflare import Sink, by_type

ROOT = Path(__file__).resolve().parents[2]
FX = json.loads((ROOT / "test/fixtures/snowflake.json").read_text())
HOST = "https://org1-acct1.snowflakecomputing.com"


def lower(r):
    return {k.lower(): v for k, v in r.items()}


def test_urls_models_and_splits():
    assert snowflake_account(f"{HOST}/api/v2/cortex/v1") == {"host": HOST}
    assert snowflake_account(f"{HOST}/api/v2/statements") is None
    assert snowflake_slug("claude-3-7-sonnet") == "anthropic/claude-sonnet-3-7"
    assert snowflake_slug("openai-gpt-4.1") == "openai/gpt-4.1"
    assert snowflake_slug("openai-o4-mini") == "openai/o4-mini"
    assert snowflake_slug("llama3.1-8b") == "meta/llama-3.1-8b"
    assert snowflake_slug("snowflake-llama-3.3-70b") == "meta/llama-3.3-70b"
    assert snowflake_slug("snowflake-arctic") is None
    assert split_granular('{"input":20,"cache_read_input":1000,"cache_write_input":5,"output":4}') == \
        {"input": 20, "cached": 1000, "write": 5, "output": 4, "reasoning": 0}
    assert split_granular("{}") is None


def test_live_named_after_request_id():
    state = {"i": 0}

    def handle(request):
        c = FX["calls"][state["i"]]
        state["i"] += 1
        return httpx.Response(200, json=c["response"], headers=c["headers"])
    sink = Sink()
    client = with_solvimon(openai.OpenAI(api_key="pat", base_url=f"{HOST}/api/v2/cortex/v1",
                                         http_client=httpx.Client(transport=httpx.MockTransport(handle))), usage=sink.usage)
    for c in FX["calls"]:
        client.chat.completions.create(model=c["model"], messages=[], user="acme")
    ev = sink.events()
    # Claude: prompt_tokens leaves out the 13862 cached tokens, and Cortex calls this cache write cached_tokens.
    # Input and Output are billed; the cache tokens are left to the backfill, which knows their type.
    haiku = [e for e in ev if e["reference"].startswith("sf-cfda3435-f871-48de-98ad-dcf9f72d0938-")]
    assert by_type(haiku) == {"Input": 15, "Output": 6}
    assert len(sink.errors) == 1 and "13862 cached tokens" in str(sink.errors[0])
    gpt = [e for e in ev if e["reference"].startswith("sf-ad3d5721-")]
    assert (gpt[0]["meter_properties"][0]["value"], gpt[0]["meter_properties"][1]["value"]) == ("openai", "gpt-5-mini")
    assert by_type(gpt) == {"Input": 59, "Cached Input": 13824, "Output": 11, "Reasoning": 64}


def test_live_anthropic_client_on_cortex_messages_api():
    m = FX["anthropic_messages"][0]

    def handle(request):
        assert str(request.url) == f"{HOST}/api/v2/cortex/v1/messages"
        return httpx2.Response(200, json=m["response"], headers=m["headers"])
    sink = Sink()
    client = with_solvimon(anthropic.Anthropic(auth_token="pat", base_url=f"{HOST}/api/v2/cortex",
                                               http_client=httpx2.Client(transport=httpx2.MockTransport(handle))),
                           usage=sink.usage, customer="acme")
    client.messages.create(model="claude-haiku-4-5", max_tokens=10, messages=[])
    ev = sink.events()
    assert all(e["reference"].startswith("sf-cd93c796-af90-4333-b439-de5ccbc9b22b-") for e in ev)
    assert by_type(ev) == {"Input": 15, "Cache Write": 13866, "Output": 6}


def test_with_raw_response_still_gives_headers_and_tracks():
    c = FX["calls"][1]
    sink = Sink()
    client = with_solvimon(openai.OpenAI(api_key="pat", base_url=f"{HOST}/api/v2/cortex/v1", http_client=httpx.Client(
        transport=httpx.MockTransport(lambda r: httpx.Response(200, json=c["response"], headers=c["headers"])))),
        usage=sink.usage)
    raw = client.chat.completions.with_raw_response.create(model=c["model"], messages=[], user="acme")
    assert raw.headers["x-snowflake-request-id"] == c["headers"]["x-snowflake-request-id"]
    assert raw.parse().usage.prompt_tokens == 13883
    assert all(e["reference"].startswith("sf-ad3d5721-") for e in sink.events())


def test_rows_to_generations():
    a = snowflake_row_to_generation({**lower(FX["rest_rows"][0]), "source": "rest"})["generation"]
    assert a["reference"] == "sf-cfda3435-f871-48de-98ad-dcf9f72d0938"
    assert a["types"]["Cache Write"] == 13862 and a["types"]["Cached Input"] == 0 and a["types"]["Input"] == 15
    assert a["created"].isoformat(timespec="milliseconds") == "2026-12-19T13:00:00.000+00:00"  # the hour bucket
    q = snowflake_row_to_generation({**lower(FX["aisql_rows"][0]), "source": "aisql"})["generation"]
    assert q["reference"] == "sfq-01c92cf0-0005-3d52-0000-0004214a52f9-AI_COMPLETE-llama3.1-8b-1797685200000"
    assert "snowflake-arctic" in snowflake_row_to_generation(lower(FX["rest_rows"][2]))["warning"]
    assert snowflake_row_to_generation(lower(FX["rest_rows"][2]), {"snowflake-arctic": "openai/gpt-4.1"})["generation"]["model"] == "gpt-4.1"
    assert "no token split" in snowflake_row_to_generation({"id": "x", "tokens": "9"})["warning"]


def test_backfill_polls_and_reads_partitions():
    rows = FX["rest_rows"]
    cols = list(rows[0])
    data = [[r[c] for c in cols] for r in rows]
    seen = []

    def request(method, url, headers, body):
        seen.append((method, url, headers, body))
        if method == "POST":
            return 202, json.dumps({"statementHandle": "h1"})
        if parse_qs(urlparse(url).query).get("partition") == ["1"]:
            return 200, json.dumps({"data": data[2:]})
        return 200, json.dumps({"statementHandle": "h1", "data": data[:2], "resultSetMetaData": {
            "rowType": [{"name": c} for c in cols], "partitionInfo": [{}, {}]}})
    sink = Sink(default_customer="acme")
    out = backfill_snowflake(host=f"{HOST}/", token="pat", warehouse="WH", usage=sink.usage, request=request,
                             since="2026-12-19T00:00:00Z", until="2026-12-20T00:00:00Z", sleep=lambda s: None)
    assert out == {"cursor": "2026-12-19T17:06:42.789Z", "rows": 3, "tracked": 2, "events": 6,
                   "skipped": {"no_customer": 0, "no_tokens": 0, "unmapped": 1}}
    post = json.loads(seen[0][3])
    assert "CORTEX_REST_API_USAGE_HISTORY" in post["statement"] and post["warehouse"] == "WH"
    assert seen[0][2]["X-Snowflake-Authorization-Token-Type"] == "PROGRAMMATIC_ACCESS_TOKEN"
    assert seen[1][1] == f"{HOST}/api/v2/statements/h1"
    ev = sink.events()
    assert next(e for e in ev if e["reference"].startswith("sf-ad3d5721"))["customer_reference"] == "zz-probe"
    assert by_type([e for e in ev if e["reference"].startswith("sf-cfda3435")]) == {"Input": 15, "Cache Write": 13862, "Output": 6}
    assert len(sink.errors) == 1


def test_backfill_aisql_customer_from_query_tag():
    rows = FX["aisql_rows"]

    def request(method, url, headers, body):
        return 200, json.dumps({"statementHandle": "h2", "resultSetMetaData": {"rowType": [{"name": c} for c in rows[0]]},
                                "data": [list(r.values()) for r in rows]})
    sink = Sink()
    out = backfill_snowflake(host=HOST, token="pat", usage=sink.usage, request=request, source="aisql",
                             since="2026-12-19T00:00:00Z", until="2026-12-20T00:00:00Z")
    assert out["tracked"] == 1
    ev = sink.events()
    assert by_type(ev) == {"Input": 17, "Output": 5} and ev[0]["customer_reference"] == "zz-sdk-autocreate-20261219-a"
