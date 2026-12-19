#!/usr/bin/env python3
"""Write src/aliases.json: provider model aliases (such as Mistral's "-latest" names) -> the name on the rate card.

Providers echo the alias as the response's model, so without this the event names a model the card doesn't list.

    MISTRAL_API_KEY=... python3 scripts/gen_aliases.py
"""
import json, os, urllib.request
from pathlib import Path

here = Path(__file__).resolve().parent.parent
cards = json.loads((here / "src/models.json").read_text())


def mistral():
    req = urllib.request.Request("https://api.mistral.ai/v1/models",
                                 headers={"Authorization": f"Bearer {os.environ['MISTRAL_API_KEY']}", "User-Agent": "solvimon-llm-metering"})
    data = json.load(urllib.request.urlopen(req))["data"]
    card, out = set(cards.get("mistral", [])), {}
    for m in data:
        names = {m["id"], *m.get("aliases", [])}
        on_card = sorted(n for n in names if n in card)
        for n in names - card if on_card else ():
            out.setdefault(n, on_card[0])
    return dict(sorted(out.items()))


aliases = {"mistral": mistral()}
for out in ("src/aliases.json", "python/solvimon_llm_metering/aliases.json"):
    (here / out).write_text(json.dumps(aliases, indent=1) + "\n")
print({p: len(a) for p, a in aliases.items()}, "aliases -> src/aliases.json, python/solvimon_llm_metering/aliases.json")
