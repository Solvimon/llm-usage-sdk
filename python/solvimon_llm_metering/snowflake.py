"""Snowflake Cortex: live tracking reads the x-snowflake-request-id header of the Cortex REST API (its
OpenAI-compatible endpoint), and the backfill reads SNOWFLAKE.ACCOUNT_USAGE through the SQL API:
CORTEX_REST_API_USAGE_HISTORY (REST calls) and CORTEX_AISQL_USAGE_HISTORY (AI_COMPLETE and the other AI SQL
functions). A REST call is named sf-<request id>-<token type> both ways, so a call tracked live and read back from
the view is billed once. Mirrors src/snowflake.js.

Tested against a Cortex-enabled account on 2026-12-19. The views bucket rows by hour (START_TIME, USAGE_TIME).
"""
from __future__ import annotations

import json
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional, Union

from .cloudflare import _USER_AGENT, CUSTOMER_KEY
from .providers import resolve_model, snowflake_slug, token_split


def _num(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def _parse(v):
    if not v:
        return None
    if isinstance(v, (dict, list)):
        return v
    try:
        return json.loads(v)
    except (TypeError, ValueError):
        return None


def split_granular(granular) -> Optional[dict]:
    """A usage view's TOKENS_GRANULAR ({"input": 120, "output": 40, "cache_read_input": 900, ...}) -> token counts
    per type, or None when it names none. Each key is its own bucket: cache reads and writes are not inside input."""
    parts = {"input": 0, "cached": 0, "write": 0, "output": 0, "reasoning": 0}
    seen = False

    def walk(o):
        nonlocal seen
        for key, v in (o or {}).items():
            if isinstance(v, dict):
                walk(v)
                continue
            k = str(key).lower()
            slot = ("cached" if re.search(r"cache.*read|cached", k) else "write" if re.search(r"cache.*(write|creat)", k)
                    else "reasoning" if re.search(r"reason|thinking", k) else "output" if re.search(r"output|completion", k)
                    else "input" if re.search(r"input|prompt", k) else None)
            if slot:
                parts[slot] += _num(v)
                seen = True
    g = _parse(granular)
    if isinstance(g, dict):
        walk(g)
    return parts if seen else None


def customer_of_tag(tag) -> Optional[str]:
    """The customer a row's QUERY_TAG names: JSON {"solvimon_customer": ...}, or "solvimon_customer=<ref>"."""
    if not tag:
        return None
    o = _parse(tag)
    if isinstance(o, dict) and o.get(CUSTOMER_KEY):
        return str(o[CUSTOMER_KEY])
    m = re.search(rf"(?:^|[;,&\s]){CUSTOMER_KEY}=([^;,&\s]+)", str(tag))
    return m.group(1) if m else None


def snowflake_row_to_generation(row: dict, model_map: Optional[dict] = None) -> dict:
    """One usage row (as backfill_snowflake selects it) -> {"generation"}, {"skip"} or {"warning"}.
    model_map: Cortex model name -> "maker/model", for models the SDK can't place."""
    model_map = model_map or {}
    rid = (row or {}).get("id")
    if not rid:
        return {"warning": "usage row has no id"}
    parts = split_granular(row.get("tokens_granular"))
    if parts is None:
        if _num(row.get("tokens")):
            return {"warning": f"row {rid} has no token split (TOKENS_GRANULAR): can't price {row.get('tokens')} tokens"}
        return {"skip": "no tokens"}
    if not any(parts.values()):
        return {"skip": "no tokens"}
    slug = model_map.get(row.get("model_name")) or snowflake_slug(row.get("model_name"))
    if not slug:
        name = row.get("model_name")
        return {"warning": f"can't tell the maker of Cortex model {name}: pass model_map={{'{name}': 'maker/model'}}"}
    resolved = resolve_model(slug)
    if not resolved["provider"]:
        return {"warning": f"provider of {row.get('model_name')} is not on the managed rate cards"}
    ms = row.get("time_ms")
    created = datetime.fromtimestamp(int(_num(ms)) / 1000, timezone.utc) if ms is not None else None
    return {"generation": {
        "reference": f"sfq-{rid}" if row.get("source") == "aisql" else f"sf-{rid}",
        "provider": resolved["provider"], "model": resolved["model"], "known": resolved["known"],
        "created": created, "tier": None, **token_split(parts), "cost": {},
    }}


_SOURCES = {
    "rest": """SELECT REQUEST_ID AS id, DATE_PART(epoch_millisecond, START_TIME) AS time_ms, MODEL_NAME AS model_name,
      TOKENS AS tokens, TO_JSON(TOKENS_GRANULAR) AS tokens_granular, QUERY_TAG AS query_tag, USER_ID AS user_id,
      NULL AS function_name
    FROM SNOWFLAKE.ACCOUNT_USAGE.CORTEX_REST_API_USAGE_HISTORY WHERE START_TIME >= TO_TIMESTAMP_LTZ(?, 3)""",
    "aisql": """SELECT CONCAT_WS('-', QUERY_ID, FUNCTION_NAME, MODEL_NAME, DATE_PART(epoch_millisecond, USAGE_TIME)) AS id,
      DATE_PART(epoch_millisecond, USAGE_TIME) AS time_ms, MODEL_NAME AS model_name, TOKENS AS tokens,
      TO_JSON(TOKENS_GRANULAR) AS tokens_granular, QUERY_TAG AS query_tag, USER_ID AS user_id, FUNCTION_NAME AS function_name
    FROM SNOWFLAKE.ACCOUNT_USAGE.CORTEX_AISQL_USAGE_HISTORY WHERE USAGE_TIME >= TO_TIMESTAMP_LTZ(?, 3)""",
}


def _page(source: str, size: int) -> str:
    return f"""SELECT * FROM ({_SOURCES[source]})
WHERE (time_ms > ? OR (time_ms = ? AND id > ?)) AND time_ms < ?
ORDER BY time_ms, id LIMIT {max(1, int(size))}"""


def _ms(d) -> int:
    if isinstance(d, datetime):
        d = d if d.tzinfo else d.replace(tzinfo=timezone.utc)
        return int(d.timestamp() * 1000)
    return _ms(datetime.fromisoformat(str(d).replace("Z", "+00:00")))


def _iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def backfill_snowflake(*, host: str, token: str, usage, token_type: str = "PROGRAMMATIC_ACCESS_TOKEN",
                       warehouse: Optional[str] = None, role: Optional[str] = None, source: str = "rest",
                       since=None, until=None, customer: Union[str, Callable[[dict], Optional[str]], None] = None,
                       model_map: Optional[dict] = None, settle: float = 3 * 3600.0, max_rows: Optional[int] = None,
                       page_size: int = 1000, request: Optional[Callable] = None, sleep=time.sleep) -> dict:
    """Read Cortex usage from SNOWFLAKE.ACCOUNT_USAGE after `since` up to `until` and queue it on `usage` (a
    SolvimonUsage). Returns {"cursor", "rows", "tracked", "events", "skipped"} once everything is queued and flushed;
    pass cursor as the next run's since (since is exclusive).

    host: https://<account>.snowflakecomputing.com. token: a programmatic access token (or a key-pair JWT / OAuth
    token with token_type "KEYPAIR_JWT" / "OAUTH"). source: "rest" (Cortex REST API calls, default) or "aisql"
    (AI_COMPLETE and other AI SQL functions). until: default now minus `settle` seconds (ACCOUNT_USAGE lags by up
    to a few hours). customer: a string or a function of the row; default the row's QUERY_TAG solvimon_customer,
    then usage.default_customer. request(method, url, headers, body) -> (status, text) replaces the HTTP call.
    """
    if not (host and token):
        raise ValueError("backfill_snowflake: host and token are required")
    if not hasattr(usage, "track_generation"):
        raise TypeError("backfill_snowflake: usage must be a SolvimonUsage")
    if source not in _SOURCES:
        raise ValueError('backfill_snowflake: source must be "rest" or "aisql"')
    if request is None:
        from .usage import _urllib_request as request
    base = f"{str(host).rstrip('/')}/api/v2/statements"
    headers = {"Authorization": f"Bearer {token}", "X-Snowflake-Authorization-Token-Type": token_type,
               "Content-Type": "application/json", "Accept": "application/json", "User-Agent": _USER_AGENT}

    def call(method, url, body=None):
        for attempt in range(5):
            status, text = request(method, url, headers, json.dumps(body).encode() if body is not None else None)
            if status == 429 or status >= 500:
                if attempt == 4:
                    raise RuntimeError(f"Snowflake SQL API: HTTP {status}")
                sleep(0.5 * 2 ** attempt)
                continue
            try:
                data = json.loads(text or "{}")
            except ValueError:
                data = {"message": text}
            if status >= 300:
                raise RuntimeError(f"Snowflake SQL API: HTTP {status} {str(data.get('message', data))[:300]}")
            return status, data

    def query(binds):
        body = {"statement": _page(source, page_size), "timeout": 600,
                "bindings": {str(i + 1): {"type": t, "value": str(v)} for i, (t, v) in enumerate(binds)}}
        if warehouse:
            body["warehouse"] = warehouse
        if role:
            body["role"] = role
        status, res = call("POST", base, body)
        polls = 0
        while status == 202:  # still running: poll its handle
            polls += 1
            if polls > 120:
                raise RuntimeError("Snowflake SQL API: statement still running after 10 minutes")
            sleep(5)
            status, res = call("GET", f"{base}/{res['statementHandle']}")
        meta = res.get("resultSetMetaData") or {}
        cols = [c["name"].lower() for c in meta.get("rowType", [])]
        data = list(res.get("data") or [])
        for p in range(1, len(meta.get("partitionInfo") or [None])):
            data.extend(call("GET", f"{base}/{res['statementHandle']}?partition={p}")[1].get("data") or [])
        return [{**dict(zip(cols, r)), "source": source} for r in data]

    now = datetime.now(timezone.utc)
    after_ms = _ms(since if since is not None else now - timedelta(days=1))
    after_id = "\uffff"  # since is exclusive
    until_ms = _ms(until if until is not None else now - timedelta(seconds=settle))
    stats = {"cursor": _iso(after_ms), "rows": 0, "tracked": 0, "events": 0,
             "skipped": {"no_customer": 0, "no_tokens": 0, "unmapped": 0}}
    limit = max_rows if max_rows is not None else float("inf")
    while stats["rows"] < limit and after_ms < until_ms:
        rows = query([("FIXED", after_ms), ("FIXED", after_ms), ("FIXED", after_ms), ("TEXT", after_id),
                      ("FIXED", until_ms)])
        for row in rows:
            if stats["rows"] >= limit:
                break
            stats["rows"] += 1
            res = snowflake_row_to_generation(row, model_map)
            if "skip" in res:
                stats["skipped"]["no_tokens"] += 1
            elif "generation" not in res:
                stats["skipped"]["unmapped"] += 1
                usage._report(RuntimeError(f"snowflake {source} {row.get('id')}: {res.get('warning')}"))
            else:
                c = (customer(row) if callable(customer) else customer) or customer_of_tag(row.get("query_tag")) \
                    or usage.default_customer
                if not c:
                    stats["skipped"]["no_customer"] += 1
                else:
                    stats["events"] += usage.track_generation(res["generation"], customer=c, response=row)
                    stats["tracked"] += 1
            after_ms, after_id = int(_num(row["time_ms"])), row["id"]
            stats["cursor"] = _iso(after_ms)
        if len(rows) < page_size:
            break
    usage.flush()
    return stats
