"""Cloudflare AI Gateway: live tracking reads the gateway's response headers, the backfill reads its Logs API.

Both name a call's events after its gateway log id (cf-<log id>-<token type>), and Solvimon keeps the first event
it gets with a reference, so a call tracked live and read back from the logs is billed once.
"""
from __future__ import annotations

import json
import time
import urllib.parse
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional, Union

from .providers import to_generation

CLOUDFLARE_API = "https://api.cloudflare.com/client/v4"
CUSTOMER_KEY = "solvimon_customer"  # the cf-aig-metadata key the wrapper sets and the backfill reads
_MAX_METADATA = 5  # Cloudflare keeps at most 5 metadata entries per request
# gateway.ai.cloudflare.com refuses urllib's default User-Agent (403, error code 1010).
_USER_AGENT = "solvimon-llm-metering"


def _header(headers, name: str):
    if not headers:
        return None
    try:
        v = headers.get(name)
        if v is not None:
            return v
    except AttributeError:
        pass
    try:
        for k in headers:
            if str(k).lower() == name:
                return headers[k]
    except TypeError:
        pass
    return None


def gateway_response(headers) -> dict:
    """A gateway response's headers -> {"log_id", "cached"}. cached is True for a cache hit: no provider call."""
    status = _header(headers, "cf-aig-cache-status")
    return {"log_id": _header(headers, "cf-aig-log-id") or None, "cached": str(status or "").upper() == "HIT"}


def _parse_meta(v) -> dict:
    if not v:
        return {}
    if isinstance(v, dict):
        return dict(v)
    try:
        o = json.loads(v)
        return o if isinstance(o, dict) else {}
    except (TypeError, ValueError):
        return {}


def metadata_header(customer, existing=None) -> Optional[str]:
    """The cf-aig-metadata value with the Solvimon customer added to what is already set, or None when it can't
    be added (no customer, or the 5 keys Cloudflare keeps are taken)."""
    if customer is None or customer == "":
        return None
    meta = _parse_meta(existing)
    if CUSTOMER_KEY not in meta and len(meta) >= _MAX_METADATA:
        return None
    meta[CUSTOMER_KEY] = str(customer)
    return json.dumps(meta, separators=(",", ":"))


def _shape_of(body) -> Optional[str]:
    if not isinstance(body, dict):
        return None
    if body.get("object") == "response":
        return "openai-responses"
    if body.get("type") == "message" and body.get("usage"):
        return "anthropic"
    if body.get("usageMetadata") or body.get("usage_metadata"):
        return "gemini"
    if body.get("usage") and (body.get("object") == "chat.completion" or isinstance(body.get("choices"), list)):
        return "openai"
    return None


def _from_counts(log: dict):
    """A log's token counts in the shape of its provider's own usage block. Anthropic's tokens_in leaves out
    cache reads and writes; the others count cache reads in. Gemini's tokens_out leaves out reasoning."""
    um = log.get("usage_metadata") if isinstance(log.get("usage_metadata"), dict) else {}

    def num(*keys):
        for k in keys:
            try:
                v = float(um.get(k) or 0)
            except (TypeError, ValueError):
                v = 0
            if v > 0:
                return round(v)
        return 0

    cached = num("input_cached_tokens", "cache_read_input_tokens", "cachedContentTokenCount")
    write = num("input_cache_creation_tokens", "cache_creation_input_tokens")
    reasoning = num("reasoningTokens", "reasoning_tokens")
    tin = int(log.get("tokens_in") or 0)
    tout = int(log.get("tokens_out") or 0)
    provider = str(log.get("provider") or "").lower()
    if provider == "anthropic":
        return "anthropic", {"model": log.get("model"), "usage": {
            "input_tokens": tin, "output_tokens": tout,
            "cache_read_input_tokens": cached, "cache_creation_input_tokens": write}}
    if provider.startswith("google"):
        return "gemini", {"modelVersion": log.get("model"), "usageMetadata": {
            "promptTokenCount": tin, "candidatesTokenCount": tout,
            "thoughtsTokenCount": reasoning, "cachedContentTokenCount": cached}}
    return "openai", {"model": log.get("model"), "usage": {
        "prompt_tokens": tin, "completion_tokens": tout,
        "prompt_tokens_details": {"cached_tokens": cached}, "completion_tokens_details": {"reasoning_tokens": reasoning}}}


def log_to_generation(log: dict, body=None) -> dict:
    """One gateway log entry -> {"generation"} (named cf-<log id>), {"skip"} for a failed call or a cache hit, or
    {"warning"}. With body (the stored response, from /logs/{id}/response) the tokens are read the way the live
    wrapper reads them, so both make identical events; without it they come from the log's counts."""
    if not isinstance(log, dict) or not log.get("id"):
        return {"warning": "log entry has no id"}
    if log.get("cached"):
        return {"skip": "cached"}
    if log.get("success") is False:
        return {"skip": "failed"}
    ctx = {"gateway": {"provider": log.get("provider")}, "requested": log.get("model"), "reference": f"cf-{log['id']}"}
    parsed = body
    if isinstance(parsed, (str, bytes)):
        try:
            parsed = json.loads(parsed)
        except ValueError:
            parsed = None
    api = _shape_of(parsed)
    out = to_generation(api, parsed, ctx) if api else None
    if not out or not out.get("generation"):
        a, synthetic = _from_counts(log)
        out = to_generation(a, synthetic, ctx)
    g = out.get("generation")
    if g:
        try:
            g["created"] = datetime.fromisoformat(str(log.get("created_at")).replace("Z", "+00:00"))
        except ValueError:
            pass
        if not any(g["types"].values()):
            return {"skip": "no tokens"}
    return out


def customer_of_log(log: dict) -> Optional[str]:
    """The customer a log names in its metadata (CUSTOMER_KEY), or None."""
    return _parse_meta((log or {}).get("metadata")).get(CUSTOMER_KEY)


def _urllib_get(url: str, headers: dict) -> tuple:
    import urllib.error
    import urllib.request
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, res.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def _iso(d) -> str:
    if isinstance(d, datetime):
        d = d if d.tzinfo else d.replace(tzinfo=timezone.utc)
        return d.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return _iso(datetime.fromisoformat(str(d).replace("Z", "+00:00")))


def backfill_cloudflare(*, account_id: str, gateway_id: str, api_token: str, usage, since=None, until=None,
                        customer: Union[str, Callable[[dict], Optional[str]], None] = None, bodies: bool = True,
                        settle: float = 300.0, max_logs: Optional[int] = None,
                        get: Optional[Callable[[str, dict], tuple]] = None, sleep=time.sleep) -> dict:
    """Read a gateway's logs after `since` up to `until` and queue the usage of every successful, uncached call on
    `usage` (a SolvimonUsage). Calls already tracked live are not billed again: both use the log id. Returns
    {"cursor", "logs", "tracked", "events", "skipped"} once everything is queued and flushed; pass cursor as the
    next run's since (since is exclusive).

    api_token: a Cloudflare API token with AI Gateway Read. since: datetime or ISO time, default 24 hours ago.
    until: default now minus `settle` seconds (logs land after the call ends). customer: a string or a function of
    the log entry; default the log's solvimon_customer metadata, then usage.default_customer. bodies: read each
    stored response so tokens split the same as live (default True). get(url, headers) -> (status, text) replaces
    the HTTP call.
    """
    if not (account_id and gateway_id and api_token):
        raise ValueError("backfill_cloudflare: account_id, gateway_id and api_token are required")
    if not hasattr(usage, "track_generation"):
        raise TypeError("backfill_cloudflare: usage must be a SolvimonUsage")
    get = get or _urllib_get
    base = (f"{CLOUDFLARE_API}/accounts/{urllib.parse.quote(account_id, safe='')}/ai-gateway/gateways/"
            f"{urllib.parse.quote(gateway_id, safe='')}/logs")
    headers = {"Authorization": f"Bearer {api_token}", "User-Agent": _USER_AGENT, "Accept": "application/json"}
    now = datetime.now(timezone.utc)
    cursor = _iso(since if since is not None else now - timedelta(days=1))
    end = _iso(until if until is not None else now - timedelta(seconds=settle))

    def fetch(url):
        for attempt in range(5):
            status, text = get(url, headers)
            if status == 429 or status >= 500:
                if attempt == 4:
                    raise RuntimeError(f"Cloudflare logs: HTTP {status}")
                sleep(0.5 * 2 ** attempt)
                continue
            return status, text
        raise RuntimeError("Cloudflare logs: unreachable")

    stats = {"cursor": cursor, "logs": 0, "tracked": 0, "events": 0,
             "skipped": {"no_customer": 0, "no_tokens": 0, "unmapped": 0}}
    # since is exclusive, so a run resumed from the last run's cursor starts after its last log. Later pages start
    # 1 ms before the cursor and skip the ids already read there, so logs sharing a millisecond are kept.
    seen: Optional[set] = None
    while max_logs is None or stats["logs"] < max_logs:
        frm = cursor if seen is None else _iso(datetime.fromisoformat(cursor.replace("Z", "+00:00")) - timedelta(milliseconds=1))
        if seen is None:
            seen = set()
        if frm >= end:
            break
        filters = [
            {"key": "created_at", "operator": "gt", "value": [frm]}, {"key": "created_at", "operator": "lt", "value": [end]},
            {"key": "success", "operator": "eq", "value": [True]}, {"key": "cached", "operator": "eq", "value": [False]},
        ]
        qs = urllib.parse.urlencode({"per_page": "50", "order_by": "created_at", "order_by_direction": "asc",
                                     "filters": json.dumps(filters)})
        status, text = fetch(f"{base}?{qs}")
        try:
            page = json.loads(text)
        except ValueError:
            page = {}
        if status >= 400 or page.get("success") is False:
            raise RuntimeError(f"Cloudflare logs: HTTP {status} {json.dumps(page.get('errors', page))[:300]}")
        logs = [x for x in page.get("result") or [] if isinstance(x, dict) and x.get("id") and x["id"] not in seen]
        if not logs:
            break
        for log in logs:
            if max_logs is not None and stats["logs"] >= max_logs:
                break
            stats["logs"] += 1
            body = None
            if bodies and log.get("collect_log_payload") is not False:
                try:
                    s2, t2 = fetch(f"{base}/{urllib.parse.quote(log['id'], safe='')}/response")
                    body = t2 if s2 < 400 else None
                except RuntimeError:
                    body = None
            out = log_to_generation(log, body)
            if out.get("skip"):
                stats["skipped"]["no_tokens"] += 1
            elif not out.get("generation"):
                stats["skipped"]["unmapped"] += 1
                usage._report(RuntimeError(f"cloudflare log {log['id']}: {out.get('warning')}"))
            else:
                c = customer(log) if callable(customer) else customer
                c = c or customer_of_log(log) or usage.default_customer
                if not c:
                    stats["skipped"]["no_customer"] += 1
                else:
                    stats["events"] += usage.track_generation(out["generation"], customer=c, response=log)
                    stats["tracked"] += 1
            if log.get("created_at") != cursor:
                cursor = log.get("created_at")
                seen = set()
            seen.add(log["id"])
        stats["cursor"] = cursor
    usage.flush()
    return stats
