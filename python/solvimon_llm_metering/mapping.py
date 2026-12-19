"""Turn a response into Solvimon llm_token_usage events. Mirrors src/mapping.js. Pure functions, no I/O."""
from __future__ import annotations

import time
import uuid
from datetime import datetime, timezone
from typing import Optional

from .cost import allocate_cost, cost_value
from .providers import to_generation

TIERS = {"default": "Standard", "auto": "Standard", "standard": "Standard", "unspecified": "Standard",
         "on_demand": "Standard", "flex": "Flex", "priority": "Priority", "batch": "Batch"}


def _iso_seconds(d: datetime) -> str:
    return d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # Solvimon refuses milliseconds


def _tier_name(tier) -> str:
    t = getattr(tier, "value", tier)  # enums
    return TIERS.get(str(t or "default").lower(), "Standard")


def generation_to_events(g: dict, customer: str, meter: str = "llm_token_usage") -> list:
    costs = allocate_cost(g["types"], g.get("cost"))
    timestamp = _iso_seconds(g.get("created") or datetime.now(timezone.utc))
    ref = g.get("reference") or f"local-{int(time.time() * 1000)}-{uuid.uuid4().hex[:10]}"
    tier = _tier_name(g.get("tier"))
    events = []
    for type_, count in g["types"].items():
        if not count:
            continue
        values = [{"reference": "llm_tokens", "number": str(count)}]
        if costs:
            values.append(cost_value(costs[type_]))  # only OpenRouter reports cost
        events.append({
            "meter_reference": meter,
            "customer_reference": str(customer),
            "reference": f"{ref}-{type_.lower().replace(' ', '-')}",  # Solvimon drops references it has seen
            "timestamp": timestamp,
            "meter_properties": [
                {"reference": "llm_provider", "value": g["provider"]},
                {"reference": "llm_model", "value": g["model"]},
                {"reference": "llm_service_tier", "value": tier},
                {"reference": "llm_token_type", "value": type_},
                {"reference": "llm_prompt_tokens", "value": str(g["prompt_tokens"])},
            ],
            "meter_values": values,
        })
    return events


def response_to_events(response: dict, customer: Optional[str] = None, tier=None, api: str = "openrouter",
                       provider: Optional[str] = None, model: Optional[str] = None, models=None,
                       meter: str = "llm_token_usage", gateway: Optional[dict] = None, requested: Optional[str] = None,
                       reference: Optional[str] = None, databricks: Optional[dict] = None,
                       snowflake: Optional[dict] = None) -> dict:
    """One response (a dict) -> {"events": [...], "warning": str | None}. Never raises."""
    if not customer:
        return {"events": [], "warning": "no customer: pass user on the request or set customer/default_customer"}
    try:
        ctx = {"tier": tier, "provider": provider, "model": model}
        if gateway is not None:
            ctx.update(gateway=gateway, requested=requested)
        if databricks is not None:
            ctx.update(databricks=databricks, requested=requested)
        if snowflake is not None:
            ctx.update(snowflake=snowflake, requested=requested)
        if reference:
            ctx["reference"] = reference
        out = to_generation(api, response, ctx, models)
    except Exception as e:  # noqa: BLE001 - tracking never raises into the caller
        return {"events": [], "warning": f"could not read the response: {e}"}
    g = out.get("generation")
    if not g:
        return {"events": [], "warning": out.get("warning")}
    events = generation_to_events(g, customer, meter)
    warning = None if g["known"] else f"model {g['model']} is not on the {g['provider']} card in this SDK version: sent, and Solvimon refuses it if its meter does not list the model either"
    return {"events": events, "warning": "; ".join(w for w in (warning, g.get("note")) if w) or None}
