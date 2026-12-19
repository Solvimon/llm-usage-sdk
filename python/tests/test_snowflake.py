"""Snowflake Cortex: live tracking (a real openai client against Cortex-shaped responses) and backfill_snowflake
(rows as the SQL API returns them) must name every call alike. The data is written from Snowflake's documented
formats (see the fixture's note)."""
import json
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import httpx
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
    haiku = [e for e in ev if e["reference"].startswith("sf-0d3e5914-1c2b-4272-932e-15c42d905801-")]
    assert by_type(haiku) == {"Input": 20, "Cached Input": 1000, "Output": 4}
    gpt = [e for e in ev if e["reference"].startswith("sf-fe120f83-")]
    assert (gpt[0]["meter_properties"][0]["value"], gpt[0]["meter_properties"][1]["value"]) == ("openai", "gpt-4.1")


def test_rows_to_generations():
    a = snowflake_row_to_generation({**lower(FX["rest_rows"][0]), "source": "rest"})["generation"]
    assert a["reference"] == "sf-0d3e5914-1c2b-4272-932e-15c42d905801"
    assert a["types"]["Cached Input"] == 1000 and a["types"]["Input"] == 20
    assert a["created"].isoformat(timespec="milliseconds") == "2026-12-19T17:06:40.123+00:00"
    q = snowflake_row_to_generation({**lower(FX["aisql_rows"][0]), "source": "aisql"})["generation"]
    assert q["reference"] == "sfq-01bf-0000-0001-AI_COMPLETE-llama3.1-8b-1797700100000"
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
    assert out == {"cursor": "2026-12-19T17:06:42.789Z", "rows": 3, "tracked": 2, "events": 5,
                   "skipped": {"no_customer": 0, "no_tokens": 0, "unmapped": 1}}
    post = json.loads(seen[0][3])
    assert "CORTEX_REST_API_USAGE_HISTORY" in post["statement"] and post["warehouse"] == "WH"
    assert seen[0][2]["X-Snowflake-Authorization-Token-Type"] == "PROGRAMMATIC_ACCESS_TOKEN"
    assert seen[1][1] == f"{HOST}/api/v2/statements/h1"
    ev = sink.events()
    assert next(e for e in ev if e["reference"].startswith("sf-fe120f83"))["customer_reference"] == "zz-probe"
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
    assert by_type(ev) == {"Input": 5000, "Output": 400} and ev[0]["customer_reference"] == "acme-batch"
