"""The sender: queue events, send them to Solvimon in batches from a background thread. Standard library only."""
from __future__ import annotations

import atexit
import contextlib
import contextvars
import json
import logging
import re
import threading
import time
import urllib.error
import urllib.request
from typing import Callable, Optional

from .mapping import generation_to_events, response_to_events
from .meter import MeterKeeper, extra_for, has_problem, meter_problem, resolve_meter, to_meter

log = logging.getLogger("solvimon")

HOSTS = {"live": "https://api.solvimon.com/v1", "test": "https://test.api.solvimon.com/v1"}

_customer: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar("solvimon_customer", default=None)


@contextlib.contextmanager
def with_customer(customer: str):
    """Bill every tracked call made inside this block (and tasks started from it) to this customer."""
    token = _customer.set(customer)
    try:
        yield
    finally:
        _customer.reset(token)


def current_customer() -> Optional[str]:
    return _customer.get()


class SolvimonError(Exception):
    def __init__(self, message: str, events: Optional[list] = None):
        super().__init__(message)
        self.events = events or []


def _default_on_error(e: Exception) -> None:
    log.warning("[solvimon] %s", e)


def _to_dict(obj):
    """SDK response objects (pydantic models, dataclasses) -> plain dicts. Dicts pass through."""
    if obj is None or isinstance(obj, dict):
        return obj
    for attr in ("model_dump", "to_dict", "dict"):
        fn = getattr(obj, attr, None)
        if callable(fn):
            try:
                return fn()
            except TypeError:
                continue
    return getattr(obj, "__dict__", None)


Post = Callable[[str, dict, bytes], int]


def _urllib_request(method: str, url: str, headers: dict, body: Optional[bytes]) -> tuple:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, res.read(1_000_000).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        # Read it whole: an error for a refused property value lists every allowed value, easily over 10 KB.
        return e.code, e.read(1_000_000).decode("utf-8", "replace")


def _urllib_post(url: str, headers: dict, body: bytes) -> tuple:
    return _urllib_request("POST", url, headers, body)


def _error(text: str) -> dict:
    try:
        err = json.loads(text)
        return err if isinstance(err, dict) else {}
    except ValueError:
        # Cut off or not JSON: still find the fields that name the event.
        return {k: m.group(1) for k in ("field", "resource_id", "resource_type", "message")
                if (m := re.search(rf'"{k}"\s*:\s*"([^"]*)"', text))}


def _bad_event(err: dict, count: int) -> Optional[int]:
    """The index of the event an ingest error is about, from "meter_datas.<n>" in its resource_id or field."""
    for where in (err.get("resource_id"), err.get("field")):
        m = re.match(r"meter_datas\.(\d+)\.", where or "")
        if m and int(m.group(1)) < count:
            return int(m.group(1))
    return None


# What create_customer creates: an ACTIVE (Solvimon refuses usage for a DRAFT customer) processing-only customer, so
# it gets no invoices of its own.
_CREATED = {"status": "ACTIVE", "roles": ["PROCESSING_ONLY"]}


def _refused_property(err: dict, event: dict) -> Optional[dict]:
    """The property an "INVALID_FIELD meter_datas.<n>..meter_properties.<m>.value" error refused."""
    m = re.search(r"meter_properties\.(\d+)\.value$", str(err.get("field") or ""))
    props = event.get("meter_properties") or []
    if m and int(m.group(1)) < len(props) and props[int(m.group(1))].get("reference"):
        return props[int(m.group(1))]
    return None


def _new_customer(reference: str) -> dict:
    """What create_customer=True creates: a processing-only organization named after its reference."""
    return {"reference": reference, "type": "ORGANIZATION", **_CREATED, "organization": {"legal_name": reference}}


MAX_BATCH = 50  # Solvimon's limit on meter_datas per ingest request


class SolvimonUsage:
    """Queue usage and send it to Solvimon in the background: after flush_at events or flush_interval seconds.

    Call flush() before a serverless function returns; at normal interpreter exit the queue is flushed for you.
    """

    def __init__(self, api_key: str, environment: Optional[str] = None, *, base_url: Optional[str] = None,
                 default_customer: Optional[str] = None, flush_at: int = 100, flush_interval: float = 1.0,
                 max_retries: int = 5, create_customer=False, meter=None,
                 on_error: Callable[[Exception], None] = _default_on_error,
                 on_meter_change: Callable[[str], None] = lambda m: log.info("[solvimon] %s", m),
                 post: Optional[Callable[[str, dict, bytes], tuple]] = None,
                 request: Optional[Callable[[str, str, dict, Optional[bytes]], tuple]] = None,
                 sleep: Callable[[float], None] = time.sleep):
        if not api_key:
            raise ValueError("SolvimonUsage: api_key is required")
        if not base_url and environment not in HOSTS:
            raise ValueError('SolvimonUsage: environment must be "live" or "test"')
        self.api_key = api_key
        self.default_customer = default_customer
        self.flush_at = flush_at
        self.flush_interval = flush_interval
        self.max_retries = max_retries
        self.on_error = on_error
        self.create_customer = create_customer
        self.base = base_url or HOSTS[environment]
        self.url = f"{self.base}/events/ingest-list"
        self.customers_url = f"{self.base}/customers"
        self._created: dict = {}  # customer reference -> could its events be sent again
        self._request = request or _urllib_request
        self._post = post or (lambda url, headers, body: self._request("POST", url, headers, body))
        self.meter = resolve_meter(meter)  # raises on a bad meter option: a setup mistake, not a runtime one
        self._keeper = None if self.meter["managed"] else MeterKeeper(self.meter, self._call, self._report, on_meter_change)
        self._sleep = sleep
        self._queue: list = []
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()  # one batch on the wire at a time, in order
        self._timer: Optional[threading.Timer] = None
        atexit.register(self.flush)

    def track(self, response, *, customer: Optional[str] = None, tier=None, api: Optional[str] = None,
              provider: Optional[str] = None, model: Optional[str] = None, properties: Optional[dict] = None,
              gateway: Optional[dict] = None, requested: Optional[str] = None, reference: Optional[str] = None,
              databricks: Optional[dict] = None, snowflake: Optional[dict] = None) -> int:
        """Queue the usage of one response (an SDK object or a dict). Never raises. Returns events queued.

        api: "openrouter" (default), "openai", "openai-responses", "anthropic", "gemini", "mistral" or "bedrock".
        properties: a custom meter's own properties for this response, {reference: value}.
        """
        try:
            customer = customer or _customer.get() or self.default_customer
            data = _to_dict(response)
            out = response_to_events(data, customer=customer, tier=tier, api=api or "openrouter",
                                     provider=provider, model=model, gateway=gateway, requested=requested,
                                     reference=reference, databricks=databricks, snowflake=snowflake)
            if out["warning"]:
                rid = (data or {}).get("id") or (data or {}).get("response_id") or "response"
                self._report(SolvimonError(f"{rid}: {out['warning']}"))
            return self._enqueue(out["events"], customer, data, properties)
        except Exception as e:  # noqa: BLE001
            self._report(e)
            return 0

    def track_generation(self, generation: dict, *, customer: Optional[str] = None, properties: Optional[dict] = None,
                         response=None) -> int:
        """Queue one generation (from to_generation or log_to_generation) as events. Never raises. Returns events
        queued. backfill_cloudflare uses this; response is passed to a custom meter's extra properties."""
        try:
            customer = customer or _customer.get() or self.default_customer
            if not customer:
                self._report(SolvimonError(f"{generation.get('reference') or 'generation'}: no customer"))
                return 0
            return self._enqueue(generation_to_events(generation, customer), customer, response, properties)
        except Exception as e:  # noqa: BLE001
            self._report(e)
            return 0

    def _enqueue(self, events: list, customer, data, properties) -> int:
        if not events:
            return 0
        if not self.meter["managed"]:
            p = {x["reference"]: x["value"] for x in events[0]["meter_properties"]}
            info = {"customer": customer, "provider": p.get("llm_provider"), "model": p.get("llm_model"),
                    "service_tier": p.get("llm_service_tier"), "response": data}
            events = to_meter(events, self.meter, {**(extra_for(self.meter, info) or {}), **(properties or {})})
        with self._lock:
            self._queue.extend(events)
            full = len(self._queue) >= self.flush_at
            if not full and self._timer is None:
                self._timer = threading.Timer(self.flush_interval, self._flush_in_background)
                self._timer.daemon = True  # never keep the process alive just for usage
                self._timer.start()
        if full:
            threading.Thread(target=self.flush, daemon=True).start()
        return len(events)

    def _flush_in_background(self) -> None:
        try:
            self.flush()
        except Exception as e:  # noqa: BLE001
            self._report(e)

    def flush(self) -> None:
        """Send everything queued and wait for it. Safe to call from any thread."""
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            batch, self._queue = self._queue, []
        with self._send_lock:
            # Solvimon's ingest takes at most 50 events per request; a larger one is refused whole (400).
            for i in range(0, len(batch), MAX_BATCH):
                self._send(batch[i:i + MAX_BATCH])

    async def aflush(self) -> None:
        """flush() for async code, without blocking the event loop."""
        import asyncio

        await asyncio.to_thread(self.flush)

    def shutdown(self) -> None:
        self.flush()
        try:
            atexit.unregister(self.flush)
        except Exception:  # noqa: BLE001
            pass

    def _send(self, chunk: list) -> None:
        """Solvimon checks a whole request before it stores anything, so one bad event (an unknown customer, a
        property value that is not in the meter's list) refuses all of them. The error names the event
        (meter_datas.<n>): drop just that one, or for an unknown customer create it first when create_customer is set,
        and resend the rest."""
        headers = {"X-API-KEY": self.api_key, "Content-Type": "application/json"}
        attempt = 0
        resent: set = set()  # customers created for this chunk: resent once, never in a loop
        fixed: dict = {}  # meter problems fixed for this chunk -> times, so a fix never loops
        while chunk:
            status, text = 0, ""
            try:
                status, text = self._post(self.url, headers, json.dumps({"meter_datas": chunk}).encode())
                if 200 <= status < 300:
                    return
            except Exception as e:  # noqa: BLE001 - network error: retry
                text = str(e)
            retryable = status == 0 or status == 429 or status >= 500
            if retryable and attempt < self.max_retries:
                self._sleep(min(0.5 * 2 ** attempt, 15))
                attempt += 1
                continue
            message = f"Solvimon {status or 'network error'}: {text[:300]}"
            err = {} if retryable else _error(text)
            # A custom meter missing what the events need: create or extend it, then send again.
            problem = meter_problem(status, err, chunk, self.meter) if self._keeper and not retryable else None
            if problem:
                key = (problem["kind"], problem.get("reference"), problem.get("value"))
                times = fixed.get(key, 0)
                # A change reaches ingest about a second later (a new list value: 0.8 s on the test API): wait 1 s
                # after making it, then 1, 2 and 4 s while ingest still refuses, before giving up.
                if times < 4 and (times > 0 or self._keeper.fix(problem, chunk)):
                    fixed[key] = times + 1
                    self._sleep(2 ** max(0, times - 1))
                    continue
                if problem["kind"] != "meter":
                    dropped = [e for e in chunk if has_problem(e, problem)]
                    chunk = [e for e in chunk if not has_problem(e, problem)]
                    self._report(SolvimonError(message, dropped))
                    continue
            bad = _bad_event(err, len(chunk))
            if bad is None:
                self._report(SolvimonError(message, chunk))
                return
            unknown = status == 404 and err.get("resource_type") == "CUSTOMER"
            customer = chunk[bad].get("customer_reference")
            if unknown and customer and customer not in resent and self._ensure_customer(customer):
                resent.add(customer)
                continue
            # Every event of an unknown customer, or with the same refused property value (a model the meter doesn't
            # list yet), fails the same way: drop them together rather than one per request.
            refused = _refused_property(err, chunk[bad])
            if unknown:
                same = lambda e: e.get("customer_reference") == customer  # noqa: E731
            elif refused:
                same = lambda e: refused in (e.get("meter_properties") or [])  # noqa: E731
            else:
                bad_event = chunk[bad]
                same = lambda e: e is bad_event  # noqa: E731
            dropped = [e for e in chunk if same(e)]
            chunk = [e for e in chunk if not same(e)]
            self._report(SolvimonError(message, dropped))

    def _call(self, method: str, path: str, body=None) -> tuple:
        """A call to the Solvimon API besides ingest: (status, json dict, text). Raises only on a network error."""
        headers = {"X-API-KEY": self.api_key, "Content-Type": "application/json"}
        status, text = self._request(method, f"{self.base}/{path}", headers,
                                     None if body is None else json.dumps(body).encode())
        return status, _error(text), text

    def _ensure_customer(self, reference: str) -> bool:
        """Create a customer the API does not know, once per reference for the life of this instance. Runs under
        the send lock, so one creation at a time. True when its events can be sent again."""
        if not self.create_customer:
            return False
        if reference not in self._created:
            self._created[reference] = self._create_customer(reference)
        return self._created[reference]

    def _create_customer(self, reference: str) -> bool:
        try:
            customer = _new_customer(reference)
            if self.create_customer is not True:
                body = self.create_customer(reference)
                if body is True:
                    return True  # the function created it itself
                if not body:
                    return False  # the function said no: drop the events
                customer = {**_CREATED, **body, "reference": reference}
            headers = {"X-API-KEY": self.api_key, "Content-Type": "application/json"}
            status, text = self._post(self.customers_url, headers, json.dumps(customer).encode())
            if 200 <= status < 300:
                return True
            # Created meanwhile by another process: its events can go now. The API answers 400, field "reference",
            # "reference already in use" (test API, 2026-12-19).
            err = _error(text)
            if status == 400 and err.get("field") == "reference" and "already in use" in str(err.get("message", "")).lower():
                return True
            self._report(SolvimonError(f"Solvimon could not create customer {reference}: {status} {text[:300]}"))
            return False
        except Exception as e:  # noqa: BLE001
            self._report(SolvimonError(f"Solvimon could not create customer {reference}: {e}"))
            return False

    def _report(self, e: Exception) -> None:
        try:
            self.on_error(e)
        except Exception:  # noqa: BLE001 - a failing on_error never reaches the caller
            pass
