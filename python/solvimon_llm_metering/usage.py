"""The sender: queue events, send them to Solvimon in batches from a background thread. Standard library only."""
from __future__ import annotations

import atexit
import contextlib
import contextvars
import json
import logging
import math
import re
import secrets
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Callable, Optional

from .mapping import generation_to_events, response_to_events
from .meter import MANAGED, MeterKeeper, extra_for, has_problem, meter_problem, resolve_meter, to_meter
from .providers import learn_models, resolve_model
from .store import MemoryStore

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
    """An error for on_error. events: the events it is about (dropped, or not sent); stored: True when they wait in
    the store instead, to be sent again when Solvimon answers (then count says how many); rejected: True when Solvimon
    refused them and they wait in the rejected store, to be sent again later."""

    def __init__(self, message: str, events: Optional[list] = None, *, stored: bool = False, count: int = 0,
                 rejected: bool = False):
        super().__init__(message)
        self.events = events or []
        self.stored = stored
        self.count = count
        self.rejected = rejected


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
            return res.status, res.read(1_000_000).decode("utf-8", "replace"), dict(res.headers.items())
    except urllib.error.HTTPError as e:
        # Read it whole: an error for a refused property value lists every allowed value, easily over 10 KB.
        return e.code, e.read(1_000_000).decode("utf-8", "replace"), dict(e.headers.items())


def _response(r: tuple) -> tuple:
    """(status, text, headers) from what request/post returned: a custom one may leave the headers out."""
    return r[0], r[1], (r[2] if len(r) > 2 and r[2] else {})


def _request_id(headers: dict) -> Optional[str]:
    return next((v for k, v in headers.items() if k.lower() == "x-request-id"), None)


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


def _event_time(t) -> str:
    """A timestamp option -> Solvimon's format: a datetime, an ISO string, or epoch seconds (or milliseconds)."""
    if t is None:
        d = datetime.now(timezone.utc)
    elif isinstance(t, datetime):
        d = t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    elif isinstance(t, (int, float)) and not isinstance(t, bool):
        d = datetime.fromtimestamp(t / 1000 if t >= 1e12 else t, timezone.utc)
    elif isinstance(t, str):
        try:
            d = datetime.fromisoformat(t.replace("Z", "+00:00"))
        except ValueError:
            raise ValueError(f"track_event: timestamp {t} is not a date") from None
        d = d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    else:
        raise ValueError(f"track_event: timestamp {t!r} is not a date")
    return d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # Solvimon refuses milliseconds


def _number(x) -> Optional[str]:
    """x as a finite number's string, or None."""
    if isinstance(x, bool):
        return None
    try:
        f = float(x)
    except (TypeError, ValueError):
        return None
    return str(x).strip() if math.isfinite(f) else None


def to_event(meter: str, customer, *, properties: Optional[dict] = None, values: Optional[dict] = None,
             reference: Optional[str] = None, timestamp=None) -> dict:
    """track_event's arguments -> one Solvimon meter_data. Raises ValueError on a bad event."""
    if not meter or not isinstance(meter, str):
        raise ValueError("track_event: meter (a meter reference) is required")
    if meter == MANAGED["reference"]:
        raise ValueError(f"track_event: {meter} is the managed LLM meter: use track() for it")
    if not customer:
        raise ValueError(f"track_event {meter}: no customer: pass customer or set default_customer")
    meter_values = []
    for ref, v in (values or {}).items():
        if isinstance(v, dict):
            amount = _number(v.get("amount"))
            if amount is None or not v.get("currency"):
                raise ValueError(f"track_event {meter}: value {ref} must be a number or {{'amount', 'currency'}}")
            meter_values.append({"reference": ref, "amount": {"quantity": amount, "currency": str(v["currency"])}})
        else:
            n = _number(v)
            if n is None:
                raise ValueError(f"track_event {meter}: value {ref} is not a number: {v!r}")
            meter_values.append({"reference": ref, "number": n})
    if not meter_values:
        raise ValueError(f"track_event {meter}: at least one value is required")
    return {
        "meter_reference": meter,
        "customer_reference": str(customer),
        # Solvimon drops a reference it has seen: pass your own to make a retried track_event() safe too.
        "reference": str(reference) if reference else f"evt-{int(time.time() * 1000)}-{secrets.token_hex(5)}",
        "timestamp": _event_time(timestamp),
        "meter_properties": [{"reference": r, "value": str(v).lower() if isinstance(v, bool) else str(v)}
                             for r, v in (properties or {}).items() if v is not None],
        "meter_values": meter_values,
    }


class SolvimonUsage:
    """Queue usage and send it to Solvimon in the background: after flush_at events or flush_interval seconds.

    Call flush() before a serverless function returns; at normal interpreter exit the queue is flushed for you.
    """

    def __init__(self, api_key: str, environment: Optional[str] = None, *, base_url: Optional[str] = None,
                 default_customer: Optional[str] = None, flush_at: int = 50, flush_interval: float = 1.0,
                 max_retries: int = 5, create_customer=False, meter=None, event_meters: Optional[dict] = None,
                 store=None,
                 retry_stored_interval: float = 60.0,
                 rejected_store=None,
                 retry_rejected_interval: float = 600.0,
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
        self._on_meter_change = on_meter_change
        self._keeper = None if self.meter["managed"] else MeterKeeper(self.meter, self._call, self._report, on_meter_change)
        # track_event's meters: create them and their fields (setup), and extend ENUM lists (auto_enum) only when asked;
        # a typo in a meter reference should not become a new meter.
        self.event_meters = {"setup": bool((event_meters or {}).get("setup", False)),
                             "auto_enum": bool((event_meters or {}).get("auto_enum", False))}
        self._keepers: dict = {self.meter["reference"]: self._keeper} if self._keeper else {}
        self._sleep = sleep
        self._queue: list = []
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()  # one batch on the wire at a time, in order
        self._timer: Optional[threading.Timer] = None
        # A durable buffer (see store.py) for batches on their way to Solvimon.
        if store is not None:
            for m in ("save", "list", "remove"):
                if not callable(getattr(store, m, None)):
                    raise ValueError(f"SolvimonUsage: store.{m} must be a method")
        self.store = store
        self.retry_stored_interval = retry_stored_interval
        self._kept = False  # something waits in the store
        self._store_timer: Optional[threading.Timer] = None
        self._closed = False
        self._resender: Optional[threading.Thread] = None
        # Events Solvimon refused (an unknown customer, a model the meter doesn't list yet, a missing meter) wait here
        # and are sent again every retry_rejected_interval seconds: once the cause is fixed they are billed after all,
        # with their own references, so nothing is billed twice. False drops them after on_error, as before 0.13.0.
        if rejected_store is False:
            self.rejected_store = None
        else:
            self.rejected_store = rejected_store or (getattr(store, "rejected", None) if store is not None else None) \
                or MemoryStore(10000, lambda events: self._report(SolvimonError(
                    f"Solvimon: {len(events)} refused events dropped: more than 10000 wait in memory", events)))
            for m in ("save", "list", "remove"):
                if not callable(getattr(self.rejected_store, m, None)):
                    raise ValueError(f"SolvimonUsage: rejected_store.{m} must be a method")
        self.retry_rejected_interval = retry_rejected_interval
        self._rejected_timer: Optional[threading.Timer] = None
        self._refused = 0
        self._models: Optional[set] = None  # the managed meter's llm_model list, read when Solvimon refuses a model
        self._models_at = 0.0
        atexit.register(self.flush)
        # A rejected store that outlives the process: what an earlier run left is sent again on the timer.
        if self.rejected_store is not None and not isinstance(self.rejected_store, MemoryStore):
            try:
                if self.rejected_store.list():
                    self._start_rejected_timer()
            except Exception as e:  # noqa: BLE001
                self._report(SolvimonError(f"Solvimon rejected store: {e}"))
        if store is not None:  # send what an earlier run left behind
            self._resender = threading.Thread(target=self.resend_stored, daemon=True)
            self._resender.start()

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

    def track_event(self, meter: str, *, customer: Optional[str] = None, properties: Optional[dict] = None,
                    values: Optional[dict] = None, reference: Optional[str] = None, timestamp=None) -> int:
        """Queue one usage event for any meter of the platform: API calls, storage, seats, minutes, anything.

        Goes through the same batches, retries and store as track(). Never raises: a bad event goes to on_error.
        values: {reference: number} or {reference: {"amount": 0.25, "currency": "EUR"}}. Returns events queued (1 or 0).
        """
        try:
            customer = customer or _customer.get() or self.default_customer
            event = to_event(meter, customer, properties=properties, values=values, reference=reference,
                             timestamp=timestamp)
            return self._push([event])
        except Exception as e:  # noqa: BLE001
            self._report(e)
            return 0

    def _keeper_for(self, reference: Optional[str]):
        """The keeper for a meter, or None when the SDK may not change it."""
        if not reference or reference == MANAGED["reference"]:
            return None
        if reference not in self._keepers:
            setup, auto_enum = self.event_meters["setup"], self.event_meters["auto_enum"]
            self._keepers[reference] = MeterKeeper(
                {"reference": reference, "managed": False, "properties": {}, "values": {}, "extra_properties": None,
                 "setup": setup, "auto_enum": auto_enum},
                self._call, self._report, self._on_meter_change) if setup or auto_enum else None
        return self._keepers[reference]

    def _enqueue(self, events: list, customer, data, properties) -> int:
        if not events:
            return 0
        if not self.meter["managed"]:
            p = {x["reference"]: x["value"] for x in events[0]["meter_properties"]}
            info = {"customer": customer, "provider": p.get("llm_provider"), "model": p.get("llm_model"),
                    "service_tier": p.get("llm_service_tier"), "response": data}
            events = to_meter(events, self.meter, {**(extra_for(self.meter, info) or {}), **(properties or {})})
        return self._push(events)

    def _push(self, events: list) -> int:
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
        if not batch:
            return
        with self._send_lock:
            self._send_batch(batch)

    def _send_batch(self, batch: list) -> None:
        # Solvimon's ingest takes at most 50 events per request; a larger one is refused whole (400).
        # With a store each chunk is saved before it is sent and removed once Solvimon took it (or refused it for
        # good), as Solvimon's ingestion guide advises: a crash or an outage in between leaves it in the store.
        down = None  # the error of the first chunk Solvimon could not take after its retries
        kept = 0
        sent = False
        for i in range(0, len(batch), MAX_BATCH):
            chunk = batch[i:i + MAX_BATCH]
            batch_id = self._save(chunk)
            # Solvimon is down: don't spend the retries again on every other chunk of this flush, nor on every flush
            # while something already waits in the store (one try then; the store's own resend takes it from there).
            failed = True if down else self._send(chunk, retries=0 if self._kept else None)
            if failed:
                down = down or failed
                if batch_id is None:
                    self._report(SolvimonError(down, chunk))
                else:
                    kept += len(chunk)
                continue
            sent = True
            if batch_id is not None:
                self._forget(batch_id)
        if kept:
            self._report(SolvimonError(f"{down}; {kept} events stay in the store and are sent again when Solvimon "
                                       "answers", stored=True, count=kept))
            self._start_store_timer()
        elif sent and self._kept:
            self._drain()  # Solvimon answers again: send what was kept

    def _save(self, chunk: list):
        """Save a chunk to the store before sending it. Its id, or None without a store or when saving failed (the
        chunk is still sent; only the protection is missing)."""
        if self.store is None:
            return None
        try:
            batch_id = self.store.save(chunk)
            if batch_id is None:
                raise ValueError("store.save returned no id")
            return batch_id
        except Exception as e:  # noqa: BLE001
            self._report(SolvimonError(f"Solvimon store could not save {len(chunk)} events: {e}"))
            return None

    def _forget(self, batch_id) -> None:
        try:
            self.store.remove(batch_id)
        except Exception as e:  # noqa: BLE001
            self._report(SolvimonError(f"Solvimon store could not remove {batch_id}: {e}"))

    def _start_store_timer(self) -> None:
        self._kept = True
        if self._store_timer is not None or not self.retry_stored_interval or self._closed:
            return
        self._store_timer = threading.Timer(self.retry_stored_interval, self._store_tick)
        self._store_timer.daemon = True  # never keep the process alive just for usage
        self._store_timer.start()

    def _store_tick(self) -> None:
        self._store_timer = None
        self.resend_stored()

    def _stop_store_timer(self) -> None:
        self._kept = False
        if self._store_timer is not None:
            self._store_timer.cancel()
            self._store_timer = None

    def resend_stored(self) -> int:
        """Send the batches the store kept, oldest first, once each: stops at the first one Solvimon still can't take.
        Runs by itself at start, every retry_stored_interval seconds while something is kept, and after a send
        succeeds. Returns the number of events sent."""
        if self.store is None:
            return 0
        with self._send_lock:
            return self._drain()

    def _drain(self) -> int:
        sent = 0
        try:
            for entry in self.store.list():
                events = entry["events"]
                for i in range(0, len(events), MAX_BATCH):
                    if self._send(events[i:i + MAX_BATCH], retries=0):
                        # Still down: keep this batch (a resent part is stored once: fixed references) and the rest.
                        self._start_store_timer()
                        return sent
                self.store.remove(entry["id"])
                sent += len(events)
            self._stop_store_timer()
        except Exception as e:  # noqa: BLE001
            self._report(SolvimonError(f"Solvimon store: {e}"))
            self._start_store_timer()
        return sent

    async def aflush(self) -> None:
        """flush() for async code, without blocking the event loop."""
        import asyncio

        await asyncio.to_thread(self.flush)

    def shutdown(self) -> None:
        """Flush and stop the timers. What Solvimon could not take stays in the store for the next start."""
        self.flush()
        self._closed = True
        if self._store_timer is not None:
            self._store_timer.cancel()
            self._store_timer = None
        self._stop_rejected_timer()
        try:
            atexit.unregister(self.flush)
        except Exception:  # noqa: BLE001
            pass

    def _send(self, chunk: list, retries: Optional[int] = None, quiet: bool = False) -> Optional[str]:
        """Solvimon checks a whole request before it stores anything, so one bad event (an unknown customer, a
        property value that is not in the meter's list) refuses all of them. The error names the event
        (meter_datas.<n>): drop just that one, or for an unknown customer create it first when create_customer is set,
        and resend the rest.

        Returns the error message when Solvimon stays unreachable (network error, 429, 5xx) after the retries, or None
        once the chunk is stored or what Solvimon refused for good went to on_error."""
        retries = self.max_retries if retries is None else retries
        headers = {"X-API-KEY": self.api_key, "Content-Type": "application/json"}
        attempt = 0
        resent: set = set()  # customers created for this chunk: resent once, never in a loop
        fixed: dict = {}  # meter problems fixed for this chunk -> times, so a fix never loops
        relearned = False  # the meter's model list was read for this chunk
        while chunk:
            status, text, response_headers = 0, "", {}
            try:
                status, text, response_headers = _response(
                    self._post(self.url, headers, json.dumps({"meter_datas": chunk}).encode()))
                if 200 <= status < 300:
                    return None
            except Exception as e:  # noqa: BLE001 - network error: retry
                text = str(e)
            retryable = status == 0 or status == 429 or status >= 500
            if retryable and attempt < retries:
                self._sleep(min(0.5 * 2 ** attempt, 15))
                attempt += 1
                continue
            # Solvimon asks for the response's X-Request-Id with every error report: it finds the request in their logs.
            request_id = _request_id(response_headers)
            message = f"Solvimon {status or 'network error'}{f' (X-Request-Id {request_id})' if request_id else ''}: {text[:300]}"
            if retryable:
                return message
            err = {} if retryable else _error(text)
            # A meter missing what the events need: create or extend it when the SDK may (a custom meter, or
            # track_event's with event_meters), then send again. Otherwise drop the events it is about, and only those.
            problem = meter_problem(status, err, chunk)
            keeper = self._keeper_for(problem.get("meter")) if problem else None
            if problem and (keeper or problem["kind"] == "meter"):
                key = (problem.get("meter"), problem["kind"], problem.get("reference"), problem.get("value"))
                times = fixed.get(key, 0)
                # A change reaches ingest about a second later (a new list value: 0.8 s on the test API): wait 1 s
                # after making it, then 1, 2 and 4 s while ingest still refuses, before giving up.
                if keeper and times < 4 and (times > 0 or keeper.fix(problem, chunk)):
                    fixed[key] = times + 1
                    self._sleep(2 ** max(0, times - 1))
                    continue
                dropped = [e for e in chunk if has_problem(e, problem)]
                chunk = [e for e in chunk if not has_problem(e, problem)]
                self._refuse(message, dropped, quiet)
                continue
            bad = _bad_event(err, len(chunk))
            if bad is None:
                self._refuse(message, chunk, quiet)
                return None
            unknown = status == 404 and err.get("resource_type") == "CUSTOMER"
            customer = chunk[bad].get("customer_reference")
            if unknown and customer and customer not in resent and self._ensure_customer(customer):
                resent.add(customer)
                continue
            # Every event of an unknown customer, or with the same refused property value (a model the meter doesn't
            # list yet), fails the same way: drop them together rather than one per request.
            refused = _refused_property(err, chunk[bad])
            # The managed meter doesn't list this model: Solvimon may have added it to the rate cards under a name this
            # release doesn't know ("claude-opus-6" for "claude-opus-6-20270101"). Read the meter's list, rename, resend.
            if (refused and refused.get("reference") == MANAGED["properties"]["model"] and not relearned
                    and chunk[bad].get("meter_reference") == MANAGED["reference"]):
                relearned = True
                renamed = self._rename_models(chunk)
                if renamed is not None:
                    chunk = renamed
                    continue
            if unknown:
                same = lambda e: e.get("customer_reference") == customer  # noqa: E731
            elif refused:
                same = lambda e: refused in (e.get("meter_properties") or [])  # noqa: E731
            else:
                bad_event = chunk[bad]
                same = lambda e: e is bad_event  # noqa: E731
            dropped = [e for e in chunk if same(e)]
            chunk = [e for e in chunk if not same(e)]
            self._refuse(message, dropped, quiet)
        return None

    def _refuse(self, message: str, events: list, quiet: bool) -> None:
        """Events Solvimon refused for good: keep them in the rejected store to send again later, and tell on_error
        (unless quiet: a resend of events it was told about already)."""
        if not events:
            return
        self._refused += len(events)
        kept = False
        if self.rejected_store is not None:
            try:
                for i in range(0, len(events), MAX_BATCH):
                    self.rejected_store.save(events[i:i + MAX_BATCH])
                kept = True
                self._start_rejected_timer()
            except Exception as e:  # noqa: BLE001
                self._report(SolvimonError(f"Solvimon rejected store could not save {len(events)} events: {e}"))
        if quiet and kept:
            return
        self._report(SolvimonError(
            f"{message}; the {len(events)} events wait in the rejected store and are sent again later" if kept else message,
            events, rejected=kept))

    def _model_list(self) -> Optional[set]:
        """The managed meter's llm_model list, read at most once a minute; None when the key may not read it."""
        if time.monotonic() - self._models_at < 60 and self._models_at:
            return self._models
        self._models_at = time.monotonic()
        try:
            status, body, _ = self._call("GET", f"meter-properties/{MANAGED['properties']['model']}")
            if status == 200 and isinstance(body.get("enum_values"), list):
                self._models = set(body["enum_values"])
                learn_models(body["enum_values"])
        except Exception:  # noqa: BLE001 - no list: the events are refused as before
            pass
        return self._models

    def _rename_models(self, chunk: list) -> Optional[list]:
        """The chunk with each managed-meter model the meter doesn't list renamed to one it does, or None."""
        names = self._model_list()
        if not names:
            return None
        model_ref, provider_ref = MANAGED["properties"]["model"], MANAGED["properties"]["provider"]
        changed = False
        out = []
        for e in chunk:
            props = e.get("meter_properties") or []
            model = next((p for p in props if p.get("reference") == model_ref), None)
            if e.get("meter_reference") != MANAGED["reference"] or not model or model.get("value") in names:
                out.append(e)
                continue
            provider = next((p.get("value") for p in props if p.get("reference") == provider_ref), "") or ""
            name = resolve_model(f"{provider}/{model.get('value')}")["model"]
            if not name or name == model.get("value") or name not in names:
                out.append(e)
                continue
            changed = True
            out.append({**e, "meter_properties": [{**p, "value": name} if p is model else p for p in props]})
        return out if changed else None

    def _start_rejected_timer(self) -> None:
        if self._rejected_timer is not None or not self.retry_rejected_interval or self._closed:
            return
        self._rejected_timer = threading.Timer(self.retry_rejected_interval, self._rejected_tick)
        self._rejected_timer.daemon = True  # never keep the process alive just for usage
        self._rejected_timer.start()

    def _rejected_tick(self) -> None:
        self._rejected_timer = None
        self.resend_rejected()

    def _stop_rejected_timer(self) -> None:
        if self._rejected_timer is not None:
            self._rejected_timer.cancel()
            self._rejected_timer = None

    def resend_rejected(self) -> int:
        """Send the events Solvimon refused again, once each: what it takes now is billed, what it still refuses waits
        for the next try (without telling on_error again). Runs by itself every retry_rejected_interval seconds while
        something waits. Returns the number of events Solvimon took."""
        if self.rejected_store is None:
            return 0
        with self._send_lock:
            return self._resend_rejected()

    def _resend_rejected(self) -> int:
        taken = 0
        try:
            for entry in self.rejected_store.list():
                events = entry["events"]
                managed = any(e.get("meter_reference") == MANAGED["reference"] for e in events)
                chunk = (self._rename_models(events) if managed else None) or events
                before = self._refused
                for i in range(0, len(chunk), MAX_BATCH):
                    if self._send(chunk[i:i + MAX_BATCH], retries=0, quiet=True):
                        self._start_rejected_timer()  # Solvimon is down: this batch and the rest wait
                        return taken
                self.rejected_store.remove(entry["id"])
                taken += len(events) - (self._refused - before)
            if self.rejected_store.list():
                self._start_rejected_timer()
            else:
                self._stop_rejected_timer()
        except Exception as e:  # noqa: BLE001
            self._report(SolvimonError(f"Solvimon rejected store: {e}"))
        return taken

    def rejected(self) -> list:
        """The events that wait in the rejected store."""
        if self.rejected_store is None:
            return []
        return [e for entry in self.rejected_store.list() for e in entry["events"]]

    def clear_rejected(self) -> int:
        """Forget every refused event that waits. Returns the number forgotten."""
        if self.rejected_store is None:
            return 0
        n = 0
        with self._send_lock:
            for entry in self.rejected_store.list():
                self.rejected_store.remove(entry["id"])
                n += len(entry["events"])
        self._stop_rejected_timer()
        return n

    def _call(self, method: str, path: str, body=None) -> tuple:
        """A call to the Solvimon API besides ingest: (status, json dict, text). Raises only on a network error."""
        headers = {"X-API-KEY": self.api_key, "Content-Type": "application/json"}
        status, text, _ = _response(self._request(method, f"{self.base}/{path}", headers,
                                     None if body is None else json.dumps(body).encode()))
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
            status, text, _ = _response(self._post(self.customers_url, headers, json.dumps(customer).encode()))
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
