"""Spread one OpenRouter generation's cost (USD) over its token-type events.

Mirrors src/cost.js (and the Broadcast relay's copy): change them together. Prompt cost goes to the input-side
events and completion cost to output and reasoning, each in proportion to tokens; without a split, the total is
spread over all events. The parts add up to the reported cost exactly (integer picodollars).
"""
from __future__ import annotations

import math
from typing import Dict, Optional

COST_VALUE = "llm_cost"
COST_CURRENCY = "USD"

PROMPT = ["Input", "Cached Input", "Cache Write", "Cache Write 1h"]
COMPLETION = ["Output", "Reasoning"]
SCALE = 10**12  # Solvimon keeps 12 decimals on an amount


def _num(x) -> Optional[float]:
    if x is None or x == "" or isinstance(x, bool):
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def _units(x: float) -> int:
    return max(0, math.floor(x * 1e12 + 0.5))  # JS Math.round, not banker's rounding


def format_units(u: int) -> str:
    whole, frac = divmod(u, SCALE)
    frac_s = str(frac).rjust(12, "0").rstrip("0")
    return f"{whole}.{frac_s}" if frac_s else str(whole)


def allocate_cost(types: Dict[str, int], cost: Optional[dict] = None) -> Optional[Dict[str, str]]:
    """types: {"Input": 123, ...}; cost: {"total", "prompt", "completion"} in USD. None when the total is unknown."""
    cost = cost or {}
    total = _num(cost.get("total"))
    if total is None:
        return None
    prompt, completion = _num(cost.get("prompt")), _num(cost.get("completion"))
    with_tokens = [t for t in types if types[t] > 0]
    if not with_tokens:
        return None
    split = prompt is not None and completion is not None and abs(prompt + completion - total) < 1e-9
    groups = [(PROMPT, _units(prompt)), (COMPLETION, _units(completion))] if split else [(PROMPT + COMPLETION, _units(total))]
    out = {t: 0 for t in with_tokens}
    leftover = 0
    for names, budget in groups:
        members = [t for t in names if types.get(t, 0) > 0]
        tokens = sum(types[t] for t in members)
        if not members or not tokens:
            leftover += budget
            continue
        given = 0
        for i, t in enumerate(members):
            share = budget - given if i == len(members) - 1 else (budget * types[t]) // tokens
            out[t] += share
            given += share
    if leftover:
        biggest = with_tokens[0]
        for t in with_tokens[1:]:
            if types[t] > types[biggest]:
                biggest = t
        out[biggest] += leftover
    return {t: format_units(u) for t, u in out.items()}


def cost_value(quantity: str) -> dict:
    return {"reference": COST_VALUE, "amount": {"quantity": quantity, "currency": COST_CURRENCY}}
