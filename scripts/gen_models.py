#!/usr/bin/env python3
"""Write src/models.json: the model names on each managed LLM rate card, from llm-prices' Solvimon state.

    python3 scripts/gen_models.py [path/to/solvimon_state.json]
"""
import json, sys
from pathlib import Path

here = Path(__file__).resolve().parent.parent
state = Path(sys.argv[1] if len(sys.argv) > 1 else Path.home() / "code/llm-prices/data/solvimon_state.json")
cards = json.loads(state.read_text())["cards"]
models = {p: sorted(c.get("models", [])) for p, c in sorted(cards.items())}
for out in ("src/models.json", "python/solvimon_llm_metering/models.json"):  # the Broadcast relay ships the same list too
    (here / out).write_text(json.dumps(models, indent=1) + "\n")
print(f"{sum(map(len, models.values()))} models on {len(models)} cards -> src/models.json, python/solvimon_llm_metering/models.json")
