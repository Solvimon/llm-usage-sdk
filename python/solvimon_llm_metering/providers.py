"""Turn one LLM response, from any supported API, into a generation: rate card provider and model, token
counts per token type, and an id for the event references.

Mirrors src/providers.js and runs the same fixtures (test/fixtures/providers.json): change both together.
Responses are plain dicts here (the wrapper turns SDK objects into dicts first); keys may be snake_case or
camelCase depending on the SDK.
"""
from __future__ import annotations

import json
import math
import re
from datetime import datetime, timezone
from importlib import resources
from typing import Any, Dict, Optional
from urllib.parse import urlparse

MODELS: Dict[str, list] = json.loads(resources.files(__package__).joinpath("models.json").read_text())
# Provider aliases the cards don't list ("ministral-3b-latest") -> the card's name; see scripts/gen_aliases.py.
ALIASES: Dict[str, dict] = json.loads(resources.files(__package__).joinpath("aliases.json").read_text())

PROVIDERS = {
    "anthropic": "anthropic", "openai": "openai", "google": "google", "x-ai": "xai", "xai": "xai",
    "mistralai": "mistral", "mistral": "mistral", "deepseek": "deepseek", "qwen": "alibaba", "alibaba": "alibaba",
    "z-ai": "zai", "zai": "zai", "moonshotai": "moonshot", "moonshot": "moonshot", "minimax": "minimax",
    "cohere": "cohere", "meta": "meta", "meta-llama": "meta", "amazon": "amazon", "bytedance-seed": "bytedance",
    "bytedance": "bytedance", "xiaomi": "xiaomi", "inception": "inception", "perplexity": "perplexity",
    "ai21": "ai21", "cognition": "cognition", "upstage": "upstage", "deepseek-ai": "deepseek", "zai-org": "zai",
}

APIS = ("openrouter", "openai", "openai-responses", "anthropic", "gemini", "mistral", "bedrock")

_HOSTS = [
    (r"(^|\.)openrouter\.ai$", "openrouter"),
    (r"(^|\.)openai\.com$", "openai"), (r"\.openai\.azure\.com$", "openai"),
    (r"(^|\.)x\.ai$", "xai"), (r"(^|\.)deepseek\.com$", "deepseek"), (r"(^|\.)mistral\.ai$", "mistral"),
    (r"^generativelanguage\.googleapis\.com$", "google"), (r"(^|\.)anthropic\.com$", "anthropic"),
    (r"(^|\.)aliyuncs\.com$", "alibaba"), (r"(^|\.)moonshot\.(ai|cn)$", "moonshot"),
    (r"(^|\.)z\.ai$", "zai"), (r"(^|\.)bigmodel\.cn$", "zai"), (r"(^|\.)minimaxi?\.(io|com|chat)$", "minimax"),
    (r"(^|\.)cohere\.(ai|com)$", "cohere"), (r"(^|\.)perplexity\.ai$", "perplexity"),
]


def provider_of_base_url(base_url) -> Optional[str]:
    """The rate card provider of an OpenAI-compatible base URL, "openrouter", or None."""
    from urllib.parse import urlsplit

    try:
        host = (urlsplit(str(base_url)).hostname or "").lower()
    except ValueError:
        return None
    for pattern, provider in _HOSTS:
        if host and re.search(pattern, host):
            return provider
    return None


# Cloudflare AI Gateway provider names -> rate card provider. Gateways that host other makers' models
# (workers-ai, aws-bedrock, groq, openrouter, ...) are not here: the maker comes from the model name.
_CF_PROVIDERS = {
    "openai": "openai", "azure-openai": "openai", "anthropic": "anthropic", "google-ai-studio": "google",
    "google-vertex-ai": "google", "grok": "xai", "perplexity-ai": "perplexity", "mistral": "mistral",
    "deepseek": "deepseek", "cohere": "cohere",
}


def cloudflare_gateway(base_url) -> Optional[dict]:
    """A Cloudflare AI Gateway base URL -> {"account", "gateway", "provider"} (provider None for /compat and the
    REST API on api.cloudflare.com, where the model names it), or None for any other URL."""
    try:
        u = urlparse(str(base_url))
    except ValueError:
        return None
    host = (u.hostname or "").lower()
    parts = [x for x in u.path.split("/") if x]
    if host == "gateway.ai.cloudflare.com" and len(parts) >= 3 and parts[0] == "v1":
        prov = parts[3] if len(parts) > 3 and parts[3] != "compat" else None
        return {"account": parts[1], "gateway": parts[2], "provider": prov}
    if host == "api.cloudflare.com" and "accounts" in parts:
        i = parts.index("accounts")
        if len(parts) > i + 2 and parts[i + 2] == "ai":
            return {"account": parts[i + 1], "gateway": None, "provider": None}
    return None


_DATABRICKS_HOST = re.compile(r"\.(cloud\.databricks\.com|azuredatabricks\.net|gcp\.databricks\.com)$")
_DATABRICKS_MAKERS = [
    (re.compile(r"^claude-"), "anthropic"), (re.compile(r"^gpt-"), "openai"), (re.compile(r"^(gemini|gemma)-"), "google"),
    (re.compile(r"^llama-"), "meta"), (re.compile(r"^qwen"), "alibaba"),
    (re.compile(r"^(mistral|mixtral|ministral|codestral|magistral)"), "mistral"), (re.compile(r"^deepseek"), "deepseek"),
    (re.compile(r"^kimi"), "moonshot"), (re.compile(r"^glm-"), "zai"),
]


def databricks_workspace(base_url) -> Optional[dict]:
    """A Databricks serving base URL ("https://<workspace>/serving-endpoints") -> {"host"}, or None."""
    try:
        u = urlparse(str(base_url))
    except ValueError:
        return None
    host = (u.hostname or "").lower()
    if not _DATABRICKS_HOST.search(host) or "serving-endpoints" not in (u.path or ""):
        return None
    return {"host": f"{u.scheme}://{u.netloc}"}


def databricks_slug(name) -> Optional[str]:
    """A Databricks endpoint or model name -> "maker/model" for resolve_model, or None.
    "databricks-gpt-5-4-nano" -> "openai/gpt-5-4-nano"; "databricks-meta-llama-3-3-70b-instruct" -> "meta/llama-3-3-70b-instruct"."""
    m = str(name or "").lower()
    m = re.sub(r"^system\.ai\.", "", m)
    m = re.sub(r"^databricks-", "", m)
    m = re.sub(r"^meta-llama-", "llama-", m)
    m = re.sub(r"^qwen35-", "qwen3.5-", m)
    for rx, maker in _DATABRICKS_MAKERS:
        if rx.search(m):
            return f"{maker}/{m}"
    return None


_SNOWFLAKE_HOST = re.compile(r"\.snowflakecomputing\.(com|cn)$")


def snowflake_account(base_url) -> Optional[dict]:
    """A Snowflake Cortex base URL ("https://<account>.snowflakecomputing.com/api/v2/cortex/v1") -> {"host"}, or None."""
    try:
        u = urlparse(str(base_url))
    except ValueError:
        return None
    if not _SNOWFLAKE_HOST.search((u.hostname or "").lower()) or "/cortex" not in (u.path or ""):
        return None
    return {"host": f"{u.scheme}://{u.netloc}"}


def snowflake_slug(name) -> Optional[str]:
    """A Cortex model name -> "maker/model", or None. "claude-3-7-sonnet" -> "anthropic/claude-sonnet-3-7",
    "openai-gpt-4.1" -> "openai/gpt-4.1", "llama3.1-8b" -> "meta/llama-3.1-8b"."""
    m = str(name or "").lower()
    m = re.sub(r"^snowflake-(?=llama)", "", m)
    m = re.sub(r"^openai-", "", m)
    m = re.sub(r"^claude-(\d+(?:-\d+)?)-(opus|sonnet|haiku)$", r"claude-\2-\1", m)
    m = re.sub(r"^llama(\d)", r"llama-\1", m)
    if re.match(r"^o\d", m):
        return f"openai/{m}"
    for rx, maker in _DATABRICKS_MAKERS:
        if rx.search(m):
            return f"{maker}/{m}"
    return None


def token_split(parts: dict) -> dict:
    """Token counts per type ({"input", "cached", "write", "write1h", "output", "reasoning"}) -> {"types", "prompt_tokens"}."""
    t = _types(**{k: _n(v) for k, v in parts.items()})
    return {"types": t, "prompt_tokens": _prompt(t)}


def cloudflare_slug(provider, model) -> Optional[str]:
    """A gateway provider and model name -> "maker/model" for resolve_model, or None.
    ("workers-ai", "@cf/openai/gpt-oss-20b") -> "openai/gpt-oss-20b"."""
    m = re.sub(r"^@cf/", "", re.sub(r"^workers-ai/", "", str(model or "")))
    if not m:
        return None
    head, *rest = m.split("/")
    h = head.lower()
    if rest:
        if h in _CF_PROVIDERS:
            return f"{_CF_PROVIDERS[h]}/{rest[-1]}"
        if h == "aws-bedrock":
            return bedrock_model("/".join(rest))
        if h in PROVIDERS:
            return f"{PROVIDERS[h]}/{'/'.join(rest)}"
        return cloudflare_slug(None, "/".join(rest)) if len(rest) > 1 else None
    p = str(provider or "").lower()
    if p in _CF_PROVIDERS:
        return f"{_CF_PROVIDERS[p]}/{m}"
    if p == "aws-bedrock":
        return bedrock_model(m)
    return None


def _norm(s: str) -> str:
    return re.sub(r"[._]", "-", s.lower())


# Model names the managed meter lists that this copy of models.json doesn't know yet (learn_models): a model Solvimon
# added to the rate cards after this release. Its maker is not in the list, so it counts for every provider.
_BUNDLED = {m for names in MODELS.values() for m in names}
_LEARNED: list = []


def learn_models(names) -> None:
    """Add model names (the managed meter's llm_model list) to the ones resolve_model matches responses to."""
    for n in names or []:
        if isinstance(n, str) and n and n not in _BUNDLED and n not in _LEARNED:
            _LEARNED.append(n)


def resolve_model(slug, models=None) -> dict:
    """"anthropic/claude-opus-5.5:thinking" -> {"provider": "anthropic", "model": "claude-opus-5-5", "known": True}."""
    learned = _LEARNED if models is None or models is MODELS else []
    models = MODELS if models is None else models
    author, _, rest = str(slug or "").partition("/")
    raw = rest.split(":")[0]
    provider = PROVIDERS.get(author.lower()) if author else None
    cards = (models.get(provider, []) + learned) if provider else []
    alias = ALIASES.get(provider or "", {})
    name = raw if raw in cards else alias.get(raw, alias.get(raw.lower(), raw))
    if not provider or not name:
        return {"provider": provider, "model": name, "known": False}
    exact = next((m for m in cards if m == name), None) or next((m for m in cards if _norm(m) == _norm(name)), None)
    prefix = exact
    if not prefix:
        starts = [m for m in cards if _norm(name).startswith(_norm(m) + "-")]
        prefix = max(starts, key=len) if starts else None
    return {"provider": provider, "model": prefix or name, "known": bool(prefix)}


def _get(o, *keys):
    if not isinstance(o, dict):
        return None
    for k in keys:
        v = o.get(k)
        if v is not None:
            return v
    return None


def _n(x) -> int:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return 0
    if not math.isfinite(v):
        return 0
    return max(0, math.floor(v + 0.5))


def _types(input=0, cached=0, write=0, write1h=0, output=0, reasoning=0) -> dict:
    write1h = min(write1h, write)
    return {
        "Input": max(0, input), "Cached Input": cached, "Cache Write": write - write1h, "Cache Write 1h": write1h,
        "Output": max(0, output), "Reasoning": reasoning,
    }


def _prompt(t: dict) -> int:
    return t["Input"] + t["Cached Input"] + t["Cache Write"] + t["Cache Write 1h"]


def _split(t: dict) -> dict:
    return {"types": t, "prompt_tokens": _prompt(t)}


def _cache_outside_prompt(usage: dict, prompt: int, cache: int) -> bool:
    """Whether prompt_tokens leaves out the cached tokens, as Claude on Snowflake Cortex does
    (prompt_tokens 18, cached_tokens 19769, total_tokens 19792). OpenAI counts them in prompt_tokens."""
    if not cache:
        return False
    completion = _n(_get(usage, "completion_tokens", "completionTokens"))
    total = _get(usage, "total_tokens", "totalTokens")
    if isinstance(total, (int, float)) and not isinstance(total, bool):
        return _n(total) != prompt + completion and _n(total) == prompt + completion + cache
    return cache > prompt


def split_usage(usage: dict) -> dict:
    """Chat Completions usage: prompt_tokens includes cache reads/writes, completion_tokens includes reasoning."""
    usage = usage or {}
    pd = _get(usage, "prompt_tokens_details", "promptTokensDetails") or {}
    cd = _get(usage, "completion_tokens_details", "completionTokensDetails") or {}
    cached = _n(_get(pd, "cached_tokens", "cachedTokens") if _get(pd, "cached_tokens", "cachedTokens") is not None
                else _get(usage, "prompt_cache_hit_tokens", "cached_tokens"))
    write = _n(_get(pd, "cache_write_tokens", "cacheWriteTokens"))
    w1 = _get(pd, "cache_write_1h_tokens")
    if w1 is None:
        w1 = (_get(pd, "cache_creation") or {}).get("ephemeral_1h_input_tokens")
    reasoning = _n(_get(cd, "reasoning_tokens", "reasoningTokens"))
    prompt = _n(_get(usage, "prompt_tokens", "promptTokens"))
    outside = _cache_outside_prompt(usage, prompt, cached + write)
    return _split(_types(
        input=prompt if outside else prompt - cached - write, cached=cached, write=write,
        write1h=_n(w1), output=_n(_get(usage, "completion_tokens", "completionTokens")) - reasoning, reasoning=reasoning,
    ))


def split_responses_usage(usage: dict) -> dict:
    usage = usage or {}
    cached = _n((usage.get("input_tokens_details") or {}).get("cached_tokens"))
    reasoning = _n((usage.get("output_tokens_details") or {}).get("reasoning_tokens"))
    return _split(_types(input=_n(usage.get("input_tokens")) - cached, cached=cached,
                         output=_n(usage.get("output_tokens")) - reasoning, reasoning=reasoning))


def split_anthropic_usage(usage: dict) -> dict:
    usage = usage or {}
    return _split(_types(
        input=_n(usage.get("input_tokens")), cached=_n(usage.get("cache_read_input_tokens")),
        write=_n(usage.get("cache_creation_input_tokens")),
        write1h=_n((usage.get("cache_creation") or {}).get("ephemeral_1h_input_tokens")), output=_n(usage.get("output_tokens")),
    ))


def split_gemini_usage(u: dict) -> dict:
    u = u or {}
    prompt = _n(_get(u, "promptTokenCount", "prompt_token_count"))
    cached = _n(_get(u, "cachedContentTokenCount", "cached_content_token_count"))
    tool = _n(_get(u, "toolUsePromptTokenCount", "tool_use_prompt_token_count"))
    return _split(_types(
        input=prompt - cached + tool, cached=cached,
        output=_n(_get(u, "candidatesTokenCount", "candidates_token_count")),
        reasoning=_n(_get(u, "thoughtsTokenCount", "thoughts_token_count")),
    ))


def split_bedrock_usage(u: dict) -> dict:
    u = u or {}
    details = _get(u, "cacheDetails", "cache_details") or []
    write1h = sum(_n(_get(d, "inputTokens", "input_tokens")) for d in details
                  if str(_get(d, "ttl", "TTL")).lower() == "1h")
    return _split(_types(
        input=_n(_get(u, "inputTokens", "input_tokens")), cached=_n(_get(u, "cacheReadInputTokens", "cache_read_input_tokens")),
        write=_n(_get(u, "cacheWriteInputTokens", "cache_write_input_tokens")), write1h=write1h,
        output=_n(_get(u, "outputTokens", "output_tokens")),
    ))


def bedrock_model(model_id) -> Optional[str]:
    """A Bedrock model id, foundation-model ARN or inference-profile ARN -> "vendor/model"; None for an
    application inference profile ARN (pass the model option)."""
    s = str(model_id or "")
    if not s.startswith("arn:") and "/" in s:
        return s
    if s.startswith("arn:"):
        if not re.search(r":(foundation-model|inference-profile)/", s):
            return None
        s = s[s.rfind("/") + 1:]
    parts = s.split(".")
    if len(parts) > 2 and re.fullmatch(r"us|us-gov|eu|apac|ap|global|jp|au|ca", parts[0]):
        parts.pop(0)
    if len(parts) < 2:
        return None
    vendor = parts.pop(0)
    return f"{vendor}/{re.sub(r':[0-9]+$', '', '.'.join(parts))}"


def _money(x) -> Optional[float]:
    if x is None or x == "" or isinstance(x, bool):
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def generation_cost(usage: dict) -> dict:
    """OpenRouter only: the full cost in USD. With BYOK, OpenRouter's fee plus the upstream provider bill."""
    usage = usage or {}
    cd = usage.get("cost_details") or {}
    fee = _money(usage.get("cost"))
    upstream = _money(cd.get("upstream_inference_cost"))
    byok = usage.get("is_byok") is True and upstream is not None
    total = (fee or 0) + upstream if byok else fee
    if total is None:
        return {}
    up, uc = _money(cd.get("upstream_inference_prompt_cost")), _money(cd.get("upstream_inference_completions_cost"))
    if up is None or uc is None or not (up + uc > 0):
        return {"total": total}
    prompt = total * up / (up + uc)
    return {"total": total, "prompt": prompt, "completion": total - prompt}


def to_generation(api: str, r: Any, ctx: Optional[dict] = None, models=None) -> dict:
    """One response (a dict) -> {"generation": {...}} or {"warning": "..."}. Never raises."""
    ctx = ctx or {}
    if not r:
        return {"warning": "no response"}
    provider = ctx.get("provider")
    cost: dict = {}
    created = tier = model = rid = None
    if api in ("openrouter", "openai", "mistral"):
        usage = r.get("usage")
        if not usage:
            return {"warning": "response has no usage block"}
        split = split_usage(usage)
        rid, created, model = r.get("id"), r.get("created"), r.get("model")
        tier = _get(r, "service_tier", "serviceTier")
        if api == "openrouter":
            cost = generation_cost(usage)
        if api == "mistral":
            provider = provider or "mistral"
    elif api == "openai-responses":
        usage = r.get("usage")
        if not usage:
            return {"warning": "response has no usage block"}
        split = split_responses_usage(usage)
        rid, created, tier, model = r.get("id"), r.get("created_at"), r.get("service_tier"), r.get("model")
    elif api == "anthropic":
        usage = r.get("usage")
        if not usage:
            return {"warning": "response has no usage block"}
        split = split_anthropic_usage(usage)
        rid, tier, model = r.get("id"), usage.get("service_tier"), r.get("model")
        provider = provider or "anthropic"
    elif api == "gemini":
        usage = _get(r, "usageMetadata", "usage_metadata")
        if not usage:
            return {"warning": "response has no usageMetadata"}
        split = split_gemini_usage(usage)
        rid = _get(r, "responseId", "response_id")
        model = _get(r, "modelVersion", "model_version") or ctx.get("model")
        model = re.sub(r"^models/", "", model) if model else model
        tier = _get(usage, "serviceTier", "service_tier")
        provider = provider or "google"
    elif api == "bedrock":
        usage = r.get("usage")
        if not usage:
            return {"warning": "response has no usage block"}
        split = split_bedrock_usage(usage)
        rid = (r.get("$metadata") or {}).get("requestId") or (r.get("ResponseMetadata") or {}).get("RequestId")
        slug = bedrock_model(ctx.get("model"))
        if not slug and not ctx.get("provider"):
            return {"warning": f"can't tell the model from {ctx.get('model')}: pass the model option as \"vendor/model\""}
        if slug:
            provider = ctx.get("provider") or slug.split("/")[0]
            model = slug.split("/", 1)[1]
    else:
        return {"warning": f"unknown api {api}"}
    if model is None:
        model = ctx.get("model")

    gateway = ctx.get("gateway")
    if gateway is not None:
        # Through Cloudflare the response may name the model without its maker ("claude-sonnet-5-5") while the
        # request named both ("anthropic/claude-sonnet-5.5"): take the maker from the request then.
        slug = cloudflare_slug(gateway.get("provider"), model)
        if not slug and ctx.get("requested"):
            req = cloudflare_slug(gateway.get("provider"), ctx["requested"])
            slug = f"{req.split('/')[0]}/{model}" if req and model and "/" not in str(model) else req
        if not slug:
            return {"warning": f"can't tell the maker of {model} through the Cloudflare gateway: pass the provider option"}
        resolved = resolve_model(slug, models)
    elif ctx.get("databricks") is not None:
        # The request names the endpoint ("databricks-gpt-5-4-nano"); the response may name a dated model.
        explicit = ctx.get("model") if "/" in str(ctx.get("model") or "") else None
        slug = (explicit or databricks_slug(ctx.get("requested")) or databricks_slug(model)
                or (f"{provider}/{str(model or '').split('/')[-1]}" if provider else None))
        if not slug:
            return {"warning": f"can't tell the maker of Databricks endpoint {ctx.get('requested') or model}: "
                               "pass the model option as \"maker/model\""}
        resolved = resolve_model(slug, models)
    elif ctx.get("snowflake") is not None:
        # Cortex answers with the model name it was asked for ("claude-haiku-4-5", "openai-gpt-4.1").
        explicit = ctx.get("model") if "/" in str(ctx.get("model") or "") else None
        slug = (explicit or snowflake_slug(ctx.get("requested")) or snowflake_slug(model)
                or (f"{provider}/{str(model or '').split('/')[-1]}" if provider else None))
        if not slug:
            return {"warning": f"can't tell the maker of Cortex model {ctx.get('requested') or model}: "
                               "pass the model option as \"maker/model\""}
        resolved = resolve_model(slug, models)
    elif api == "openrouter" or (not provider and "/" in str(model or "")):
        resolved = resolve_model(model, models)
    elif provider:
        resolved = resolve_model(f"{provider}/{str(model or '').split('/')[-1]}", models)
    else:
        return {"warning": f"can't tell the provider of {model}: pass the provider option"}
    if not resolved["provider"]:
        return {"warning": f"provider of {model} is not on the managed rate cards"}
    if not resolved["model"]:
        return {"warning": "response names no model: pass the model option"}

    # Claude through Cortex's OpenAI-compatible API reports a cache write as cached_tokens, like a read
    # (CORTEX_REST_API_USAGE_HISTORY has the real split). Leave those tokens to backfill_snowflake, whose
    # events for them are named by their true type; Input and Output keep the live split.
    note = None
    t = split["types"]
    if (ctx.get("snowflake") is not None and api != "anthropic" and resolved["provider"] == "anthropic"
            and t.get("Cached Input", 0) > 0 and not t.get("Cache Write") and not t.get("Cache Write 1h")):
        note = (f"Cortex doesn't say whether Claude's {t['Cached Input']} cached tokens were read from or written to "
                "the cache: they are not billed live. Run backfill_snowflake to bill them, or call Claude through "
                "Cortex's Messages API with the Anthropic client")
        split = _split({**t, "Cached Input": 0})
    prefix = "or" if api == "openrouter" else "bedrock" if api == "bedrock" else resolved["provider"]
    when = None
    if created:
        try:
            when = datetime.fromtimestamp(float(created), tz=timezone.utc)
        except (TypeError, ValueError, OverflowError, OSError):
            when = None
    return {"generation": {
        "reference": ctx.get("reference") or (f"{prefix}-{str(rid).split(':')[0]}" if rid else None),
        "provider": resolved["provider"], "model": resolved["model"], "known": resolved["known"],
        "created": when, "tier": tier or ctx.get("tier"), **split, "cost": cost,
        **({"note": note} if note else {}),
    }}
