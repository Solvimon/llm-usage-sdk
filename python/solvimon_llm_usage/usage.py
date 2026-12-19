"""The sender: queue events, send them to Solvimon in batches from a background thread. Standard library only."""
from __future__ import annotations

import atexit
import contextlib
import contextvars
import json
import logging
import threading
import time
import urllib.error
import urllib.request
from typing import Callable, Optional

from .mapping import response_to_events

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


def _urllib_post(url: str, headers: dict, body: bytes) -> tuple:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, ""
    except urllib.error.HTTPError as e:
        return e.code, e.read()[:300].decode("utf-8", "replace")


class SolvimonUsage:
    """Queue usage and send it to Solvimon in the background: after flush_at events or flush_interval seconds.

    Call flush() before a serverless function returns; at normal interpreter exit the queue is flushed for you.
    """

    def __init__(self, api_key: str, environment: Optional[str] = None, *, base_url: Optional[str] = None,
                 default_customer: Optional[str] = None, flush_at: int = 100, flush_interval: float = 1.0,
                 max_retries: int = 5, on_error: Callable[[Exception], None] = _default_on_error,
                 post: Optional[Callable[[str, dict, bytes], tuple]] = None, sleep: Callable[[float], None] = time.sleep):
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
        self.url = f"{base_url or HOSTS[environment]}/events/ingest-list"
        self._post = post or _urllib_post
        self._sleep = sleep
        self._queue: list = []
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()  # one batch on the wire at a time, in order
        self._timer: Optional[threading.Timer] = None
        atexit.register(self.flush)

    def track(self, response, *, customer: Optional[str] = None, tier=None, api: Optional[str] = None,
              provider: Optional[str] = None, model: Optional[str] = None) -> int:
        """Queue the usage of one response (an SDK object or a dict). Never raises. Returns events queued.

        api: "openrouter" (default), "openai", "openai-responses", "anthropic", "gemini", "mistral" or "bedrock".
        """
        try:
            customer = customer or _customer.get() or self.default_customer
            data = _to_dict(response)
            out = response_to_events(data, customer=customer, tier=tier, api=api or "openrouter",
                                     provider=provider, model=model)
            if out["warning"]:
                rid = (data or {}).get("id") or (data or {}).get("response_id") or "response"
                self._report(SolvimonError(f"{rid}: {out['warning']}"))
            events = out["events"]
            if not events:
                return 0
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
        except Exception as e:  # noqa: BLE001
            self._report(e)
            return 0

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
            for i in range(0, len(batch), 500):
                self._send(batch[i:i + 500])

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
        body = json.dumps({"meter_datas": chunk}).encode()
        headers = {"X-API-KEY": self.api_key, "Content-Type": "application/json"}
        attempt = 0
        while True:
            status, text = 0, ""
            try:
                status, text = self._post(self.url, headers, body)
                if 200 <= status < 300:
                    return
            except Exception as e:  # noqa: BLE001 - network error: retry
                text = str(e)
            # 4xx other than 429 will not get better: report and drop. Retries are safe because every event
            # has a fixed reference and Solvimon ignores references it has seen.
            retryable = status == 0 or status == 429 or status >= 500
            if not retryable or attempt >= self.max_retries:
                self._report(SolvimonError(f"Solvimon {status or 'network error'}: {text}", chunk))
                return
            self._sleep(min(0.5 * 2 ** attempt, 15))
            attempt += 1

    def _report(self, e: Exception) -> None:
        try:
            self.on_error(e)
        except Exception:  # noqa: BLE001 - a failing on_error never reaches the caller
            pass
