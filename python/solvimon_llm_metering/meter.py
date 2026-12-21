"""Which meter the events go to, and in what shape. Mirrors src/meter.js and src/setup.js.

"managed" (the default): Solvimon's llm_token_usage meter, which the managed LLM rate cards are built on. Its shape is
fixed and the SDK never changes it, nor any property or value it uses.

Custom: a meter of the platform's own. The SDK maps its fields to the platform's references, adds the platform's own
properties, and (on by default) creates or extends the meter and adds new values to its lists when Solvimon refuses an
event for one of those reasons. It reacts to ingest errors, so the normal path costs no extra calls.

The API, as checked on the test API (2026-12-19):
  GET  /meters/<reference>, /meter-properties/<reference>, /meter-values/<reference>  (404 when missing)
  POST /meters, /meter-properties, /meter-values                                     (status ACTIVE works at once)
  PATCH /meters/<reference> {meter_properties | meter_values: [{id, required}]}       (the whole list)
  PATCH /meter-properties/<reference> {type: "ENUM", enum_values: [...]}             (add only; type is required)
  An ENUM can't be created empty, and a new list value is accepted by ingest about 1 s after it is added.
"""
from __future__ import annotations

import re
from typing import Callable, Optional
from urllib.parse import quote

MANAGED = {
    "reference": "llm_token_usage",
    "managed": True,
    "properties": {"provider": "llm_provider", "model": "llm_model", "service_tier": "llm_service_tier",
                   "token_type": "llm_token_type", "prompt_tokens": "llm_prompt_tokens"},
    "values": {"tokens": "llm_tokens", "cost": "llm_cost"},
}

# A custom meter's references unless the platform names its own. Never the llm_* ones: properties and values are
# shared by every meter on the platform, so changing llm_model would change the managed meter.
_CUSTOM = {
    "properties": {"provider": "provider", "model": "model", "service_tier": "service_tier", "token_type": "token_type",
                   "prompt_tokens": "prompt_tokens"},
    "values": {"tokens": "tokens", "cost": "cost"},
}

# The type a field gets when the SDK creates it. Extra properties are STRING.
FIELD_TYPES = {"provider": "ENUM", "model": "ENUM", "service_tier": "ENUM", "token_type": "ENUM",
               "prompt_tokens": "NUMBER", "tokens": "NUMBER", "cost": "AMOUNT"}

# References the SDK never creates, changes or extends.
PROTECTED = {MANAGED["reference"], *MANAGED["properties"].values(), *MANAGED["values"].values()}

_FIELD_OF = {**{r: f for f, r in MANAGED["properties"].items()}, **{r: f for f, r in MANAGED["values"].items()}}


def resolve_meter(meter=None) -> dict:
    """meter: None or "managed" for the managed meter; a reference ("ai_usage") or
    {"reference", "properties", "values", "extra_properties", "setup", "auto_enum"} for a custom one."""
    if meter is None or meter == "managed":
        return MANAGED
    o = {"reference": meter} if isinstance(meter, str) else dict(meter)
    if not o.get("reference"):
        raise ValueError('meter: pass "managed", or a custom meter as a reference or {"reference": ...}')
    if o["reference"] == MANAGED["reference"]:
        raise ValueError(f'meter: {MANAGED["reference"]} is the managed meter, which the SDK cannot change: pass meter="managed"')
    for key in o.get("properties") or {}:
        if key not in _CUSTOM["properties"]:
            raise ValueError(f"meter properties: unknown field {key}")
    for key in o.get("values") or {}:
        if key not in _CUSTOM["values"]:
            raise ValueError(f"meter values: unknown field {key}")
    if (o.get("values") or {}).get("tokens") is False:
        raise ValueError("meter values: the token count (tokens) can't be left out")
    return {
        "reference": o["reference"],
        "managed": False,
        "properties": {**_CUSTOM["properties"], **(o.get("properties") or {})},
        "values": {**_CUSTOM["values"], **(o.get("values") or {})},
        "extra_properties": o.get("extra_properties"),
        "setup": o.get("setup", True),
        "auto_enum": o.get("auto_enum", True),
    }


def field_of(meter: dict, reference: str) -> Optional[str]:
    """The SDK field a reference stands for on this meter (provider, model, ..., tokens, cost), or None."""
    for f, r in {**meter["properties"], **meter["values"]}.items():
        if r == reference:
            return f
    return None


def to_meter(events: list, meter: dict, extra: Optional[dict] = None) -> list:
    """Events in the managed shape (from response_to_events) -> events for this meter, with the platform's own
    properties ({reference: value}) added."""
    if meter["managed"]:
        return events
    props = [{"reference": r, "value": str(v)} for r, v in (extra or {}).items() if v is not None]
    out = []
    for e in events:
        out.append({
            **e,
            "meter_reference": meter["reference"],
            "meter_properties": [{"reference": meter["properties"][_FIELD_OF[p["reference"]]], "value": p["value"]}
                                 for p in e["meter_properties"] if meter["properties"].get(_FIELD_OF.get(p["reference"]))] + props,
            "meter_values": [{**v, "reference": meter["values"][_FIELD_OF[v["reference"]]]}
                             for v in e["meter_values"] if meter["values"].get(_FIELD_OF.get(v["reference"]))],
        })
    return out


def extra_for(meter: dict, info: dict) -> Optional[dict]:
    """The extra properties for one response: extra_properties as a dict, or its function's answer."""
    x = meter.get("extra_properties")
    return x(info) if callable(x) else x


def meter_problem(status: int, err: dict, chunk: list) -> Optional[dict]:
    """What an ingest error says is missing from a meter, or None:
    {"kind": "meter", "meter"} | {"kind": "property"|"value", "reference", "meter"} | {"kind": "enum", "reference",
    "value", "meter"}. meter is the reference of the meter the refused event goes to: the sender picks its keeper."""
    if status == 404 and err.get("resource_type") == "METER" and err.get("resource_id"):
        return {"kind": "meter", "meter": err["resource_id"]}
    field = str(err.get("field") or "")
    missing = re.search(r"not found|not associated", str(err.get("message") or ""), re.I)

    def at(i, key, j):
        i, j = int(i), int(j)
        items = (chunk[i].get(key) or []) if i < len(chunk) else []
        return items[j] if j < len(items) else None

    def meter_of(i):
        return chunk[int(i)].get("meter_reference")

    m = re.match(r"^meter_datas\.(\d+)\.\.meter_properties\.(\d+)\.reference$", field)
    if m and missing:
        p = at(m.group(1), "meter_properties", m.group(2))
        return {"kind": "property", "reference": p["reference"], "meter": meter_of(m.group(1))} if p else None
    m = re.match(r"^meter_datas\.(\d+)\.\.meter_values\.(\d+)$", field)
    if m and missing:
        v = at(m.group(1), "meter_values", m.group(2))
        return {"kind": "value", "reference": v["reference"], "meter": meter_of(m.group(1))} if v else None
    m = re.match(r"^meter_datas\.(\d+)\.\.meter_properties\.(\d+)\.value$", field)
    if m:
        p = at(m.group(1), "meter_properties", m.group(2))
        return ({"kind": "enum", "reference": p["reference"], "value": p["value"], "meter": meter_of(m.group(1))}
                if p and p.get("reference") else None)
    return None


def has_problem(event: dict, problem: dict) -> bool:
    """Does this event carry what the problem is about? Used to drop all such events together."""
    kind, ref = problem["kind"], problem.get("reference")
    if problem.get("meter") and event.get("meter_reference") != problem["meter"]:
        return False
    if kind == "property":
        return any(p.get("reference") == ref for p in event.get("meter_properties") or [])
    if kind == "value":
        return any(v.get("reference") == ref for v in event.get("meter_values") or [])
    if kind == "enum":
        return any(p.get("reference") == ref and p.get("value") == problem["value"] for p in event.get("meter_properties") or [])
    return True


_PATHS = {"property": "meter-properties", "value": "meter-values"}
_LISTS = {"property": "meter_properties", "value": "meter_values"}


def _human(reference: str) -> str:
    s = re.sub(r"[_-]+", " ", reference)
    return s[:1].upper() + s[1:]


def _distinct(xs) -> list:
    return list(dict.fromkeys(xs))


class MeterKeeper:
    """Creates and extends a custom meter. call(method, path, body) -> (status, json dict, text)."""

    def __init__(self, meter: dict, call: Callable, report: Callable[[Exception], None], notice: Callable[[str], None]):
        self.meter, self.call, self.report, self.notice = meter, call, report, notice
        self._once: dict = {}  # "meter", "property:<ref>", "value:<ref>" -> bool
        self._managed_ids: Optional[set] = None

    def fix(self, problem: dict, chunk: list) -> bool:
        """Fix what the problem says is missing. True when the events can be sent again."""
        chunk = [e for e in chunk if e.get("meter_reference") == self.meter["reference"]]  # this meter's events only
        if problem["kind"] == "enum":
            return self._add_values(problem["reference"], chunk) if self.meter["auto_enum"] else False
        if not self.meter["setup"]:
            return False
        key = "meter" if problem["kind"] == "meter" else f'{problem["kind"]}:{problem["reference"]}'
        if key not in self._once:
            self._once[key] = (self._create_meter(chunk) if problem["kind"] == "meter"
                               else self._attach(problem["kind"], problem["reference"], chunk))
        return self._once[key]

    def _api(self, method: str, path: str, body=None):
        status, data, text = self.call(method, path, body)
        if status >= 300 and status != 404:
            raise RuntimeError(f"{method} /{path}: {status} {' '.join(str(text).split())[:200]}")
        return status, data

    def _is_managed(self, reference: str, id_: str) -> bool:
        if reference in PROTECTED:
            return True
        if self._managed_ids is None:
            try:
                status, data, _ = self.call("GET", f'meters/{MANAGED["reference"]}', None)
                self._managed_ids = ({x.get("id") for x in (data.get("meter_properties") or []) + (data.get("meter_values") or [])}
                                     if status == 200 else set())
            except Exception:  # noqa: BLE001
                self._managed_ids = set()
        return id_ in self._managed_ids

    def _ensure(self, kind: str, reference: str, chunk: list) -> str:
        """The id of a property or value, created when the platform doesn't have it (seeded with the chunk's values)."""
        status, data = self._api("GET", f"{_PATHS[kind]}/{quote(reference, safe='')}")
        if status == 200:
            return data["id"]
        if reference in PROTECTED:
            raise RuntimeError(f"{reference} belongs to the managed meter; the SDK doesn't create it")
        key = _LISTS[kind]
        seen = [x for e in chunk for x in (e.get(key) or []) if x.get("reference") == reference]
        type_ = FIELD_TYPES.get(field_of(self.meter, reference)) or (
            "STRING" if kind == "property" else "AMOUNT" if any("amount" in v for v in seen) else "NUMBER")
        body = {"reference": reference, "name": _human(reference), "type": type_, "status": "ACTIVE"}
        if type_ == "ENUM":
            body["enum_values"] = _distinct(p["value"] for p in seen)
        status, data = self._api("POST", _PATHS[kind], body)
        if status == 404:
            raise RuntimeError(f"POST /{_PATHS[kind]}: 404")
        self.notice(f"created meter {kind} {reference} ({type_})")
        return data["id"]

    def _create_meter(self, chunk: list) -> bool:
        ref = self.meter["reference"]
        try:
            props = _distinct(p["reference"] for e in chunk for p in e.get("meter_properties") or [])
            vals = _distinct(v["reference"] for e in chunk for v in e.get("meter_values") or [])
            body = {
                "reference": ref, "name": _human(ref), "status": "ACTIVE",
                "meter_properties": [{"id": self._ensure("property", r, chunk), "required": False} for r in props],
                "meter_values": [{"id": self._ensure("value", r, chunk), "required": False} for r in vals],
            }
            status, data, text = self.call("POST", "meters", body)
            if status < 300:
                self.notice(f"created meter {ref} with {len(props)} properties and {len(vals)} values")
                return True
            if status == 400 and data.get("field") == "reference":
                return True  # created meanwhile by another process
            raise RuntimeError(f"POST /meters: {status} {' '.join(str(text).split())[:200]}")
        except Exception as e:  # noqa: BLE001
            self.report(RuntimeError(f"Solvimon could not create meter {ref}: {e}"))
            return False

    def _attach(self, kind: str, reference: str, chunk: list) -> bool:
        ref = self.meter["reference"]
        try:
            id_ = self._ensure(kind, reference, chunk)
            status, data = self._api("GET", f"meters/{quote(ref, safe='')}")
            if status == 404:
                return False  # the meter itself is missing: that error comes first
            current = data.get(_LISTS[kind]) or []
            if any(x.get("id") == id_ for x in current):
                return True
            self._api("PATCH", f"meters/{quote(ref, safe='')}",
                      {_LISTS[kind]: [{"id": x["id"], "required": x.get("required", False)} for x in current]
                       + [{"id": id_, "required": False}]})
            self.notice(f"added meter {kind} {reference} to meter {ref}")
            return True
        except Exception as e:  # noqa: BLE001
            self.report(RuntimeError(f"Solvimon could not add {kind} {reference} to meter {ref}: {e}"))
            return False

    def _add_values(self, reference: str, chunk: list) -> bool:
        """Add every value of this property in the chunk that its list doesn't have yet, in one update."""
        try:
            status, data = self._api("GET", f"meter-properties/{quote(reference, safe='')}")
            if status != 200 or data.get("type") != "ENUM":
                return False
            if self._is_managed(reference, data.get("id")):
                self.report(RuntimeError(f"Solvimon: {reference} belongs to the managed meter; the SDK doesn't add values to it"))
                return False
            have = list(data.get("enum_values") or [])
            new = _distinct(p["value"] for e in chunk for p in e.get("meter_properties") or []
                            if p.get("reference") == reference and p.get("value") not in have)
            if new:
                self._api("PATCH", f"meter-properties/{quote(reference, safe='')}", {"type": "ENUM", "enum_values": have + new})
                self.notice(f"added {', '.join(new)} to the list of {reference}")
            return True
        except Exception as e:  # noqa: BLE001
            self.report(RuntimeError(f"Solvimon could not add to the list of {reference}: {e}"))
            return False
