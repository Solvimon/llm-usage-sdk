"""Databricks Model Serving: live tracking reads the response's x-request-id, the backfill reads
system.serving.endpoint_usage through a SQL warehouse. Both name a call's events after that request id
(dbx-<request id>-<token type>), and Solvimon keeps the first event it gets with a reference, so a call tracked
live and read back from the table is billed once. Mirrors src/databricks.js.
"""
from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional, Union

from .cloudflare import _USER_AGENT, CUSTOMER_KEY
from .providers import databricks_slug, to_generation

DATABRICKS_ENDPOINT_KEY = "solvimon_endpoint"
"""The usage_context key the wrapper sets to the endpoint name, for when served_entities can't name it."""


def _ctx(v) -> dict:
    if not v:
        return {}
    if isinstance(v, dict):
        return dict(v)
    try:
        o = json.loads(v)
        return o if isinstance(o, dict) else {}
    except (TypeError, ValueError):
        return {}


def customer_of_row(row: dict) -> Optional[str]:
    """The customer a usage row names in its usage_context (solvimon_customer), or None."""
    return _ctx((row or {}).get("usage_context")).get(CUSTOMER_KEY)


def row_to_generation(row: dict, endpoints: Optional[dict] = None) -> dict:
    """One system.serving.endpoint_usage row -> {"generation"} (named dbx-<request id>), {"skip"} or {"warning"}.

    The endpoint comes from served_entities (endpoint_name, entity_name), else the request's usage_context, else
    endpoints (served_entity_id or endpoint name -> endpoint name or "maker/model"). The table only has input and
    output counts: cached input is billed as Input and reasoning as Output.
    """
    endpoints = endpoints or {}
    rid = (row or {}).get("databricks_request_id")
    if not rid:
        return {"warning": "usage row has no databricks_request_id"}
    if row.get("status_code") is not None and int(row["status_code"]) != 200:
        return {"skip": "failed"}
    inp, out = int(row.get("input_token_count") or 0), int(row.get("output_token_count") or 0)
    if not inp and not out:
        return {"skip": "no tokens"}
    ctx_endpoint = _ctx(row.get("usage_context")).get(DATABRICKS_ENDPOINT_KEY)
    named = endpoints.get(row.get("served_entity_id")) or endpoints.get(row.get("endpoint_name")) or endpoints.get(ctx_endpoint)
    endpoint = row.get("endpoint_name") or ctx_endpoint or (named if named and "/" not in named else None)
    explicit = named if named and "/" in named else None
    requested = endpoint if endpoint and databricks_slug(endpoint) else (row.get("entity_name") or endpoint)
    if not explicit and not requested:
        sid = row.get("served_entity_id")
        return {"warning": f"can't tell the endpoint of served entity {sid}: pass endpoints={{'{sid}': '<endpoint or maker/model>'}}"}
    res = to_generation("openai", {"id": rid, "usage": {"prompt_tokens": inp, "completion_tokens": out}},
                        {"databricks": {}, "requested": requested, "model": explicit, "reference": f"dbx-{rid}"})
    g = res.get("generation")
    if g is not None:
        ms = row.get("request_time_ms")
        if ms is not None:
            g["created"] = datetime.fromtimestamp(int(ms) / 1000, timezone.utc)
    return res


_SQL = """SELECT u.databricks_request_id, unix_millis(u.request_time) AS request_time_ms, u.status_code,
  u.input_token_count, u.output_token_count, to_json(u.usage_context) AS usage_context, u.served_entity_id,
  e.endpoint_name, e.entity_name
FROM system.serving.endpoint_usage u
LEFT JOIN (SELECT served_entity_id, max_by(endpoint_name, change_time) AS endpoint_name,
    max_by(entity_name, change_time) AS entity_name
  FROM system.serving.served_entities GROUP BY served_entity_id) e ON u.served_entity_id = e.served_entity_id
WHERE u.status_code = 200
  AND u.request_time >= timestamp_millis(:after_ms)
  AND (unix_millis(u.request_time) > :after_ms OR (unix_millis(u.request_time) = :after_ms AND u.databricks_request_id > :after_id))
  AND unix_millis(u.request_time) < :until_ms
ORDER BY unix_millis(u.request_time), u.databricks_request_id
LIMIT :page"""


def _ms(d) -> int:
    if isinstance(d, datetime):
        d = d if d.tzinfo else d.replace(tzinfo=timezone.utc)
        return int(d.timestamp() * 1000)
    return _ms(datetime.fromisoformat(str(d).replace("Z", "+00:00")))


def _iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def backfill_databricks(*, host: str, token: str, warehouse_id: str, usage, since=None, until=None,
                        customer: Union[str, Callable[[dict], Optional[str]], None] = None,
                        endpoints: Optional[dict] = None, settle: float = 3600.0, max_rows: Optional[int] = None,
                        page_size: int = 1000, request: Optional[Callable] = None, sleep=time.sleep) -> dict:
    """Read system.serving.endpoint_usage after `since` up to `until` and queue the usage of every successful call
    on `usage` (a SolvimonUsage). Calls already tracked live are not billed again: both use the request id. Returns
    {"cursor", "rows", "tracked", "events", "skipped"} once everything is queued and flushed; pass cursor as the
    next run's since (since is exclusive).

    host: the workspace URL. token: a token with the sql scope that can read system.serving. warehouse_id: a SQL
    warehouse. until: default now minus `settle` seconds (rows land in the table some time after the call).
    customer: a string or a function of the row; default the row's usage_context solvimon_customer, then
    usage.default_customer. endpoints: see row_to_generation. request(method, url, headers, body) -> (status, text)
    replaces the HTTP call.
    """
    if not (host and token and warehouse_id):
        raise ValueError("backfill_databricks: host, token and warehouse_id are required")
    if not hasattr(usage, "track_generation"):
        raise TypeError("backfill_databricks: usage must be a SolvimonUsage")
    if request is None:
        from .usage import _urllib_request as request
    base = f"{str(host).rstrip('/')}/api/2.0/sql/statements"
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": _USER_AGENT}

    def call(method, url, body=None):
        for attempt in range(5):
            status, text = request(method, url, headers, json.dumps(body).encode() if body is not None else None)
            if status == 429 or status >= 500:
                if attempt == 4:
                    raise RuntimeError(f"Databricks SQL: HTTP {status}")
                sleep(0.5 * 2 ** attempt)
                continue
            try:
                data = json.loads(text or "{}")
            except ValueError:
                data = {"message": text}
            if status >= 300:
                raise RuntimeError(f"Databricks SQL: HTTP {status} {str(data.get('message', data))[:300]}")
            return data

    def query(params):
        st = call("POST", base, {"warehouse_id": warehouse_id, "statement": _SQL, "parameters": params,
                                 "wait_timeout": "50s", "on_wait_timeout": "CONTINUE", "disposition": "INLINE",
                                 "format": "JSON_ARRAY"})
        polls = 0
        while (st.get("status") or {}).get("state") in ("PENDING", "RUNNING"):
            polls += 1
            if polls > 120:
                raise RuntimeError("Databricks SQL: statement still running after 10 minutes")
            sleep(5)
            st = call("GET", f"{base}/{st['statement_id']}")
        state = (st.get("status") or {}).get("state")
        if state != "SUCCEEDED":
            raise RuntimeError(f"Databricks SQL: {state} {((st.get('status') or {}).get('error') or {}).get('message', '')}".strip())
        cols = [c["name"] for c in ((st.get("manifest") or {}).get("schema") or {}).get("columns", [])]
        data = list((st.get("result") or {}).get("data_array") or [])
        nxt = (st.get("result") or {}).get("next_chunk_index")
        while nxt is not None:
            chunk = call("GET", f"{base}/{st['statement_id']}/result/chunks/{nxt}")
            data.extend(chunk.get("data_array") or [])
            nxt = chunk.get("next_chunk_index")
        return [dict(zip(cols, r)) for r in data]

    now = datetime.now(timezone.utc)
    after_ms = _ms(since if since is not None else now - timedelta(days=1))
    after_id = "\uffff"  # since is exclusive
    until_ms = _ms(until if until is not None else now - timedelta(seconds=settle))
    stats = {"cursor": _iso(after_ms), "rows": 0, "tracked": 0, "events": 0,
             "skipped": {"no_customer": 0, "no_tokens": 0, "unmapped": 0}}
    limit = max_rows if max_rows is not None else float("inf")
    while stats["rows"] < limit and after_ms < until_ms:
        rows = query([{"name": "after_ms", "value": str(after_ms), "type": "BIGINT"},
                      {"name": "after_id", "value": after_id, "type": "STRING"},
                      {"name": "until_ms", "value": str(until_ms), "type": "BIGINT"},
                      {"name": "page", "value": str(page_size), "type": "INT"}])
        for row in rows:
            if stats["rows"] >= limit:
                break
            stats["rows"] += 1
            res = row_to_generation(row, endpoints)
            if "skip" in res:
                stats["skipped"]["no_tokens"] += 1
            elif "generation" not in res:
                stats["skipped"]["unmapped"] += 1
                usage._report(RuntimeError(f"databricks request {row.get('databricks_request_id')}: {res.get('warning')}"))
            else:
                c = (customer(row) if callable(customer) else customer) or customer_of_row(row) or usage.default_customer
                if not c:
                    stats["skipped"]["no_customer"] += 1
                else:
                    stats["events"] += usage.track_generation(res["generation"], customer=c, response=row)
                    stats["tracked"] += 1
            after_ms, after_id = int(row["request_time_ms"]), row["databricks_request_id"]
            stats["cursor"] = _iso(after_ms)
        if len(rows) < page_size:
            break
    usage.flush()
    return stats
