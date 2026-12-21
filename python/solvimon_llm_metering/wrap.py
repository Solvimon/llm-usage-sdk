"""with_solvimon(client): patch an LLM client in place so every call's usage is queued for Solvimon.

Supported: openai (OpenAI / AsyncOpenAI, also pointed at OpenRouter, Azure or an OpenAI-compatible endpoint;
chat.completions.create and responses.create), anthropic (messages.create and messages.stream), google-genai
(models and aio.models generate_content / generate_content_stream, so chats too), mistralai (chat.complete,
stream and their _async forms) and boto3 bedrock-runtime (converse, converse_stream).
Tracking never raises into, or changes, the caller's request.
"""
from __future__ import annotations

import inspect
from typing import Any, Callable, Optional, Union

from .cloudflare import CUSTOMER_KEY, _header, gateway_response, metadata_header
from .databricks import DATABRICKS_ENDPOINT_KEY
from .providers import cloudflare_gateway, databricks_workspace, provider_of_base_url, snowflake_account
from .usage import SolvimonError, SolvimonUsage, _to_dict, current_customer

_MARK = "__solvimon_wrapped__"

# Cloudflare AI Gateway providers whose upstream takes stream_options.include_usage.
_STREAM_USAGE_GATEWAY = {"openai", "azure-openai", "openrouter"}


def detect_api(client) -> Optional[str]:
    """"openrouter", "openai", "anthropic", "gemini", "mistral", "bedrock" or None."""
    mod = type(client).__module__ or ""
    meta = getattr(client, "meta", None)
    if meta is not None and getattr(getattr(meta, "service_model", None), "service_name", None) == "bedrock-runtime":
        return "bedrock"
    if mod.startswith("google.genai") or (hasattr(client, "models") and hasattr(getattr(client, "models"), "generate_content")):
        return "gemini"
    if mod.startswith("mistralai"):
        return "mistral"
    if mod.startswith("anthropic"):
        return "anthropic"
    if hasattr(client, "chat") and hasattr(getattr(client, "chat"), "completions"):
        host = provider_of_base_url(getattr(client, "base_url", "")) if getattr(client, "base_url", None) else "openrouter"
        return "openrouter" if host == "openrouter" else "openai"
    return None


# ---- streams ----

class _TrackedStream:
    """Iterate the provider's stream unchanged; call see(item) for each item and done() once at the end."""

    def __init__(self, stream, see: Callable[[Any], None], done: Callable[[], None]):
        self._stream, self._see, self._done, self._finished = stream, see, done, False
        self._it = None

    def _finish(self):
        if not self._finished:
            self._finished = True
            self._done()

    def _gen(self):
        try:
            for item in self._stream:
                try:
                    self._see(item)
                except Exception:  # noqa: BLE001 - tracking never breaks the stream
                    pass
                yield item
        finally:
            self._finish()

    def __iter__(self):
        if self._it is None:
            self._it = self._gen()
        return self._it

    def __next__(self):
        return next(iter(self))

    def __enter__(self):
        enter = getattr(self._stream, "__enter__", None)
        if enter:
            enter()
        return self

    def __exit__(self, *exc):
        exit_ = getattr(self._stream, "__exit__", None)
        try:
            return exit_(*exc) if exit_ else None
        finally:
            self._finish()

    def close(self):
        try:
            close = getattr(self._stream, "close", None)
            if close:
                close()
        finally:
            self._finish()

    def __getattr__(self, name):
        return getattr(self._stream, name)


class _TrackedAsyncStream:
    def __init__(self, stream, see, done):
        self._stream, self._see, self._done, self._finished = stream, see, done, False
        self._it = None

    def _finish(self):
        if not self._finished:
            self._finished = True
            self._done()

    async def _gen(self):
        try:
            async for item in self._stream:
                try:
                    self._see(item)
                except Exception:  # noqa: BLE001
                    pass
                yield item
        finally:
            self._finish()

    def __aiter__(self):
        if self._it is None:
            self._it = self._gen()
        return self._it

    async def __anext__(self):
        return await self.__aiter__().__anext__()

    async def __aenter__(self):
        enter = getattr(self._stream, "__aenter__", None)
        if enter:
            await enter()
        return self

    async def __aexit__(self, *exc):
        exit_ = getattr(self._stream, "__aexit__", None)
        try:
            return await exit_(*exc) if exit_ else None
        finally:
            self._finish()

    async def close(self):
        try:
            close = getattr(self._stream, "close", None)
            if close:
                r = close()
                if inspect.isawaitable(r):
                    await r
        finally:
            self._finish()

    def __getattr__(self, name):
        return getattr(self._stream, name)


def _track_stream(stream, see, done):
    if hasattr(stream, "__aiter__"):
        return _TrackedAsyncStream(stream, see, done)
    return _TrackedStream(stream, see, done)


def _then(result, fn):
    """Apply fn to a call's result, whether the call was sync or returned an awaitable."""
    if inspect.isawaitable(result):
        async def run():
            return fn(await result)
        return run()
    return fn(result)


def _patch(obj, name: str, make: Callable[[Callable], Callable]) -> None:
    orig = getattr(obj, name, None)
    if orig is None or getattr(orig, _MARK, False):
        return
    new = make(orig)
    setattr(new, _MARK, True)
    setattr(obj, name, new)


def _attr(o, name):
    return o.get(name) if isinstance(o, dict) else getattr(o, name, None)


# ---- the wrapper ----

def with_solvimon(client, api_key: Optional[str] = None, environment: Optional[str] = None, *,
                  usage: Optional[SolvimonUsage] = None,
                  customer: Union[str, Callable[[dict], Optional[str]], None] = None,
                  api: Optional[str] = None, provider: Optional[str] = None, model: Optional[str] = None,
                  gateway: Union[str, bool, None] = None, gateway_metadata: bool = True,
                  stream_usage: Optional[bool] = None,
                  **usage_options):
    """Patch client in place and return it, with client.solvimon set to its SolvimonUsage.

    The customer is, in order: customer (a string, or a function of the request's keyword arguments), the one
    set with with_customer(), the request's own user field (OpenAI user / safety_identifier, Anthropic
    metadata.user_id), then default_customer.

    A Cloudflare AI Gateway base URL is detected (gateway="cloudflare" for a custom domain, False to ignore it):
    events are then named after the gateway's log id, as backfill_cloudflare names them, cache hits are not billed,
    and the customer is added to the request's cf-aig-metadata (gateway_metadata=False to leave it alone).
    """
    u = usage or SolvimonUsage(api_key, environment, **usage_options)
    api = api or detect_api(client)
    if not api:
        raise TypeError("with_solvimon: unsupported client; pass api= or call usage.track() yourself")
    host = provider_of_base_url(getattr(client, "base_url", "")) if api == "openai" else None
    provider = provider or (host if host != "openrouter" else None)

    def customer_of(kw: dict, from_request=None):
        c = customer(kw) if callable(customer) else customer
        return c or current_customer() or from_request

    gw = None
    if gateway is not False and api in ("openrouter", "openai", "anthropic"):
        gw = cloudflare_gateway(getattr(client, "base_url", "")) or ({} if gateway == "cloudflare" else None)
    # Databricks Model Serving: detected from the base URL; gateway="databricks" for a custom domain.
    dbx = None
    if gw is None and gateway is not False and api == "openai":
        dbx = databricks_workspace(getattr(client, "base_url", "")) or ({} if gateway == "databricks" else None)
    # Snowflake Cortex (its OpenAI-compatible endpoint, or its Messages API for the Anthropic client): detected from
    # the base URL; gateway="snowflake" otherwise.
    sf = None
    if gw is None and dbx is None and gateway is not False and api in ("openai", "anthropic"):
        sf = snowflake_account(getattr(client, "base_url", "")) or ({} if gateway == "snowflake" else None)

    # stream_options.include_usage makes an OpenAI-style stream end with a usage chunk. Only add it where the endpoint
    # is known to take it: a stricter OpenAI-compatible API (Mistral's refuses unknown fields) would fail the caller's
    # request. stream_usage=True adds it anyway, False never.
    if stream_usage is None:
        stream_usage = (api == "openrouter" or host == "openai" or dbx is not None or sf is not None
                        or (gw is not None and gw.get("provider") in _STREAM_USAGE_GATEWAY))

    def with_stream_usage(kw: dict) -> dict:
        own = kw.get("stream_options") or {}
        if not stream_usage or "include_usage" in own:
            return kw
        return {**kw, "stream_options": {**own, "include_usage": True}}

    def no_usage(what: str) -> None:
        hint = ("It was stopped early, or the endpoint ignored stream_options." if stream_usage
                else "Set stream_usage=True if this endpoint supports stream_options.include_usage.")
        u._report(SolvimonError(f"{what}: the stream ended without usage, so nothing was sent to Solvimon. {hint}"))

    def track(res, a, kw, headers=None, **ctx):
        tier = kw.get("service_tier") or kw.get("serviceTier")
        if isinstance(tier, dict):
            tier = tier.get("type")
        if gw is not None:
            # A cache hit never reached the provider: nothing to bill. Otherwise the events are named after the
            # gateway's log id, as backfill_cloudflare names them.
            info = gateway_response(headers)
            if info["cached"]:
                return res
            ctx.update(gateway=gw, requested=kw.get("model"))
            if info["log_id"]:
                ctx["reference"] = f"cf-{info['log_id']}"
        if sf is not None:
            # Named after Snowflake's request id, which CORTEX_REST_API_USAGE_HISTORY keeps as REQUEST_ID.
            ctx.update(snowflake=sf, requested=kw.get("model"))
            rid = _header(headers, "x-snowflake-request-id")
            if rid:
                ctx["reference"] = f"sf-{rid}"
        if dbx is not None:
            # Named after Databricks' request id, which system.serving.endpoint_usage keeps as databricks_request_id.
            ctx.update(databricks=dbx, requested=kw.get("model"))
            rid = _header(headers, "x-request-id")
            if rid:
                ctx["reference"] = f"dbx-{rid}"
        u.track(res, api=a, provider=provider, tier=tier, model=model, **ctx)
        return res

    def with_meta(kw: dict, c, raw: bool) -> dict:
        """Through a gateway: add the customer to cf-aig-metadata and ask the SDK for the raw response (headers)."""
        if dbx is not None:
            # Tag the request (usage_context) with the customer and endpoint, so backfill_databricks can bill it.
            kw = dict(kw)
            if gateway_metadata:
                body = dict(kw.get("extra_body") or {})
                ctx = {**(body.get("usage_context") or kw.pop("usage_context", None) or {}),
                       DATABRICKS_ENDPOINT_KEY: str(kw.get("model") or "")}
                cust = c or u.default_customer
                if cust:
                    ctx[CUSTOMER_KEY] = str(cust)
                body["usage_context"] = ctx
                kw["extra_body"] = body
            if raw:
                kw["extra_headers"] = {**(kw.get("extra_headers") or {}), "X-Stainless-Raw-Response": "true"}
            return kw
        if sf is not None:
            return {**kw, "extra_headers": {**(kw.get("extra_headers") or {}), "X-Stainless-Raw-Response": "true"}} if raw else kw
        if gw is None:
            return kw
        eh = dict(kw.get("extra_headers") or {})
        if gateway_metadata:
            value = metadata_header(c or u.default_customer, _header(eh, "cf-aig-metadata")
                                    or _header(getattr(client, "default_headers", None), "cf-aig-metadata"))
            if value:
                for k in [k for k in eh if str(k).lower() == "cf-aig-metadata"]:
                    del eh[k]
                eh["cf-aig-metadata"] = value
        if raw:
            eh["X-Stainless-Raw-Response"] = "true"  # what with_raw_response sets: the SDK returns headers + parse()
        return {**kw, "extra_headers": eh}

    def call(orig, args, kw, c, on):
        """orig(*args, **kw), then on(result, headers); the caller gets what on returns."""
        # The caller asked for the raw response (client.chat.completions.with_raw_response.create): give it
        # back, with parse() returning the tracked result.
        asked_raw = _header(kw.get("extra_headers"), "X-Stainless-Raw-Response") == "true"

        def unwrap(raw):
            if hasattr(raw, "parse") and hasattr(raw, "headers") and hasattr(raw, "http_response"):
                tracked = on(raw.parse(), raw.headers)
                if asked_raw:
                    raw.parse = lambda *a, **k: tracked
                    return raw
                return tracked
            return on(raw, None)
        if gw is None and dbx is None and sf is None:
            return _then(orig(*args, **kw), unwrap)
        return _then(orig(*args, **with_meta(kw, c, True)), unwrap)

    if api in ("openrouter", "openai"):
        completions = getattr(getattr(client, "chat", None), "completions", None)

        def chat_create(orig):
            def create(*args, **kw):
                c = customer_of(kw, kw.get("user") or kw.get("safety_identifier"))
                if kw.get("stream"):
                    kw = with_stream_usage(kw)
                    last = {}

                    def see(chunk):
                        if _attr(chunk, "usage"):
                            last["chunk"] = chunk
                    return call(orig, args, kw, c, lambda s, h: _track_stream(
                        s, see, lambda: track(last["chunk"], api, kw, h, customer=c) if last
                        else no_usage(f"chat.completions {kw.get('model')}")))
                return call(orig, args, kw, c, lambda r, h: track(r, api, kw, h, customer=c))
            return create

        if completions is not None:
            _patch(completions, "create", chat_create)

        responses = getattr(client, "responses", None)

        def responses_create(orig):
            def create(*args, **kw):
                c = customer_of(kw, kw.get("user") or kw.get("safety_identifier"))
                if kw.get("stream"):
                    final = {}

                    def see(event):
                        r = _attr(event, "response")
                        if r is not None and _attr(r, "usage"):
                            final["r"] = r
                    return call(orig, args, kw, c, lambda s, h: _track_stream(
                        s, see, lambda: final and track(final["r"], "openai-responses", kw, h, customer=c)))
                return call(orig, args, kw, c, lambda r, h: track(r, "openai-responses", kw, h, customer=c))
            return create

        if responses is not None and hasattr(responses, "create"):
            _patch(responses, "create", responses_create)

    elif api == "anthropic":
        messages = client.messages

        def accumulate():
            state = {}

            def see(event):
                t = _attr(event, "type")
                if t == "message_start":
                    m = _to_dict(_attr(event, "message")) or {}
                    state["msg"] = {**m, "usage": dict(m.get("usage") or {})}
                elif t == "message_delta" and "msg" in state:
                    for k, v in (_to_dict(_attr(event, "usage")) or {}).items():
                        if v is not None:
                            state["msg"]["usage"][k] = v
            return state, see

        def messages_create(orig):
            def create(*args, **kw):
                c = customer_of(kw, (kw.get("metadata") or {}).get("user_id"))
                if kw.get("stream"):
                    state, see = accumulate()
                    return call(orig, args, kw, c, lambda s, h: _track_stream(
                        s, see, lambda: "msg" in state and track(state["msg"], "anthropic", kw, h, customer=c)))
                return call(orig, args, kw, c, lambda r, h: track(r, "anthropic", kw, h, customer=c))
            return create

        # messages.stream() posts directly instead of calling create: track the final snapshot on exit.
        def messages_stream(orig):
            def stream(*args, **kw):
                c = customer_of(kw, (kw.get("metadata") or {}).get("user_id"))
                mgr = _StreamManager(orig(*args, **with_meta(kw, c, False)), None)
                mgr._on = lambda msg: track(msg, "anthropic", kw, getattr(getattr(mgr._stream, "response", None), "headers", None), customer=c)
                return mgr
            return stream

        _patch(messages, "create", messages_create)
        _patch(messages, "stream", messages_stream)

    elif api == "gemini":
        def generate(orig, streamed):
            def call(*args, **kw):
                c = customer_of(kw)
                ctx = {"customer": c, "model": model or kw.get("model")}
                if streamed:
                    last = {}

                    def see(chunk):
                        if _attr(chunk, "usage_metadata"):
                            last["c"] = chunk
                    return _then(orig(*args, **kw), lambda s: _track_stream(
                        s, see, lambda: last and u.track(last["c"], api="gemini", provider=provider, **ctx)))
                return _then(orig(*args, **kw), lambda r: (u.track(r, api="gemini", provider=provider, **ctx), r)[1])
            return call

        for models in (client.models, getattr(getattr(client, "aio", None), "models", None)):
            if models is not None:
                _patch(models, "generate_content", lambda o: generate(o, False))
                _patch(models, "generate_content_stream", lambda o: generate(o, True))

    elif api == "mistral":
        chat = client.chat

        def complete(orig):
            def call(*args, **kw):
                c = customer_of(kw)
                return _then(orig(*args, **kw), lambda r: track(r, "mistral", kw, customer=c))
            return call

        def stream(orig):
            def call(*args, **kw):
                c = customer_of(kw)
                last = {}

                def see(event):
                    data = _attr(event, "data")
                    if data is not None and _attr(data, "usage"):
                        last["d"] = data
                return _then(orig(*args, **kw), lambda s: _track_stream(
                    s, see, lambda: last and track(last["d"], "mistral", kw, customer=c)))
            return call

        for name in ("complete", "complete_async"):
            _patch(chat, name, complete)
        for name in ("stream", "stream_async"):
            _patch(chat, name, stream)

    elif api == "bedrock":
        def converse(orig):
            def call(*args, **kw):
                ctx = {"customer": customer_of(kw), "model": model or kw.get("modelId")}
                out = orig(*args, **kw)
                tier = (kw.get("serviceTier") or {}).get("type") if isinstance(kw.get("serviceTier"), dict) else None
                u.track(out, api="bedrock", provider=provider, tier=tier, **ctx)
                return out
            return call

        def converse_stream(orig):
            def call(*args, **kw):
                ctx = {"customer": customer_of(kw), "model": model or kw.get("modelId")}
                out = orig(*args, **kw)
                if not isinstance(out, dict) or "stream" not in out:
                    return out
                found = {}

                def see(event):
                    usage_block = ((event or {}).get("metadata") or {}).get("usage") if isinstance(event, dict) else None
                    if usage_block:
                        found["u"] = usage_block
                out["stream"] = _TrackedStream(out["stream"], see, lambda: found and u.track(
                    {"usage": found["u"], "ResponseMetadata": out.get("ResponseMetadata")}, api="bedrock",
                    provider=provider, **ctx))
                return out
            return call

        _patch(client, "converse", converse)
        _patch(client, "converse_stream", converse_stream)

    else:
        raise TypeError(f"with_solvimon: unknown api {api}")

    try:
        client.solvimon = u
    except Exception:  # noqa: BLE001 - some clients refuse new attributes; use the returned usage then
        pass
    return client


class _StreamManager:
    """Wraps anthropic's MessageStreamManager / AsyncMessageStreamManager; tracks the final message on exit."""

    def __init__(self, manager, on_message):
        self._m, self._on, self._stream = manager, on_message, None

    def _final(self):
        try:
            snap = getattr(self._stream, "current_message_snapshot", None)
        except Exception:  # noqa: BLE001 - no message was started
            snap = None
        if snap is not None:
            self._on(snap)

    def __enter__(self):
        self._stream = self._m.__enter__()
        return self._stream

    def __exit__(self, *exc):
        try:
            return self._m.__exit__(*exc)
        finally:
            self._final()

    async def __aenter__(self):
        self._stream = await self._m.__aenter__()
        return self._stream

    async def __aexit__(self, *exc):
        try:
            return await self._m.__aexit__(*exc)
        finally:
            self._final()

    def __getattr__(self, name):
        return getattr(self._m, name)
