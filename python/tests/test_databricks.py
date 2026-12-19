"""Databricks Model Serving: live tracking (a real openai client against captured Databricks responses) and
backfill_databricks (rows as system.serving.endpoint_usage returns them) must name every call alike."""
import json
from pathlib import Path

import httpx
import openai

from solvimon_llm_metering import (backfill_databricks, customer_of_row, databricks_slug, databricks_workspace,
                                row_to_generation, with_solvimon)
from test_cloudflare import Sink, by_type

ROOT = Path(__file__).resolve().parents[2]
FX = json.loads((ROOT / "test/fixtures/databricks.json").read_text())
HOST = "https://dbc-1234.cloud.databricks.com"


def test_urls_and_endpoints():
    assert databricks_workspace(f"{HOST}/serving-endpoints") == {"host": HOST}
    assert databricks_workspace("https://adb-1.7.azuredatabricks.net/serving-endpoints")["host"] == "https://adb-1.7.azuredatabricks.net"
    assert databricks_workspace(f"{HOST}/api/2.0") is None
    assert databricks_workspace("https://api.openai.com/v1") is None
    assert databricks_slug("databricks-gpt-5-4-nano") == "openai/gpt-5-4-nano"
    assert databricks_slug("system.ai.databricks-claude-haiku-5-5") == "anthropic/claude-haiku-5-5"
    assert databricks_slug("databricks-meta-llama-3-3-70b-instruct") == "meta/llama-3-3-70b-instruct"
    assert databricks_slug("databricks-qwen35-122b-a10b") == "alibaba/qwen3.5-122b-a10b"
    assert databricks_slug("databricks-gte-large-en") is None
    assert customer_of_row(FX["rows"][1]) == "zz-probe"


def test_live_named_after_request_id_and_tagged():
    seen, state = [], {"i": 0}

    def handle(request):
        seen.append(json.loads(request.content))
        c = FX["calls"][state["i"]]
        state["i"] += 1
        return httpx.Response(200, json=c["response"], headers=c["headers"])
    sink = Sink()
    client = with_solvimon(openai.OpenAI(api_key="dapi", base_url=f"{HOST}/serving-endpoints",
                                         http_client=httpx.Client(transport=httpx.MockTransport(handle))), usage=sink.usage)
    for c in FX["calls"]:
        client.chat.completions.create(model=c["endpoint"], messages=[], user="acme", extra_body={"usage_context": {"team": "search"}})
    assert seen[0]["usage_context"] == {"team": "search", "solvimon_endpoint": "databricks-gpt-5-4-nano", "solvimon_customer": "acme"}
    ev = sink.events()
    nano = [e for e in ev if e["reference"].startswith("dbx-710d6316-1600-4147-9346-508820585811-")]
    assert by_type(nano) == {"Input": 16, "Output": 4}
    assert nano[0]["meter_properties"][1]["value"] == "gpt-5.4-nano"
    oss = [e for e in ev if e["reference"].startswith("dbx-6acdb9fb-c0a5-4351-a7f9-5068b8baaa77-")]
    assert by_type(oss) == {"Input": 15, "Cached Input": 96, "Output": 69}


def test_rows_to_generations():
    a = row_to_generation(FX["rows"][0])["generation"]
    assert a["reference"] == "dbx-710d6316-1600-4147-9346-508820585811" and a["model"] == "gpt-5.4-nano"
    assert a["created"].isoformat(timespec="milliseconds") == "2026-12-19T12:29:54.608+00:00"
    b = row_to_generation(FX["rows"][1])["generation"]
    assert (b["provider"], b["model"]) == ("openai", "gpt-oss-20b")
    assert "e7fd403d59b233d683ef6bacac210cf1" in row_to_generation(FX["rows"][2])["warning"]
    named = row_to_generation(FX["rows"][2], {"e7fd403d59b233d683ef6bacac210cf1": "databricks-gemini-3-1-flash-lite"})
    assert named["generation"]["model"] == "gemini-3.1-flash-lite"
    assert row_to_generation({**FX["rows"][0], "input_token_count": "0", "output_token_count": "0"})["skip"] == "no tokens"


def test_backfill_pages_through_statements():
    posted = []
    rows = sorted(FX["rows"], key=lambda r: int(r["request_time_ms"]))
    cols = list(FX["rows"][0])

    def request(method, url, headers, body):
        if method == "POST":
            posted.append(json.loads(body))
            return 200, json.dumps({"statement_id": "st1", "status": {"state": "PENDING"}})
        assert url == f"{HOST}/api/2.0/sql/statements/st1"
        return 200, json.dumps({"statement_id": "st1", "status": {"state": "SUCCEEDED"},
                                "manifest": {"schema": {"columns": [{"name": c} for c in cols]}},
                                "result": {"data_array": [[r[c] for c in cols] for r in rows]}})
    sink = Sink(default_customer="acme")
    out = backfill_databricks(host=f"{HOST}/", token="dapi", warehouse_id="wh1", usage=sink.usage, request=request,
                              since="2026-12-19T12:00:00Z", until="2026-12-19T13:00:00Z", sleep=lambda s: None)
    assert out == {"cursor": "2026-12-19T12:29:55.101Z", "rows": 3, "tracked": 2, "events": 4,
                   "skipped": {"no_customer": 0, "no_tokens": 0, "unmapped": 1}}
    params = {p["name"]: p["value"] for p in posted[0]["parameters"]}
    assert params["after_ms"] == "1797681600000" and posted[0]["warehouse_id"] == "wh1"
    ev = sink.events()
    oss = [e for e in ev if e["reference"].startswith("dbx-6acdb9fb")]
    assert by_type(oss) == {"Input": 111, "Output": 69} and oss[0]["customer_reference"] == "zz-probe"
    assert next(e for e in ev if e["reference"].startswith("dbx-710d6316"))["customer_reference"] == "acme"
    assert len(sink.errors) == 1
