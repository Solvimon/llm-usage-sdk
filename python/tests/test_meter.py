"""Managed vs custom meters, against a fake Solvimon with meters, properties and values. Its errors are the real
API's (test API, 2026-12-19). Mirrors test/meter.test.js."""
import json
from pathlib import Path
from urllib.parse import unquote

import pytest

from solvimon_llm_metering import MANAGED, SolvimonUsage, resolve_meter, response_to_events, to_meter

ROOT = Path(__file__).resolve().parents[2]
REAL = next(c for c in json.loads((ROOT / "test/fixtures/providers.json").read_text())["cases"] if c["api"] == "openrouter")["response"]


class FakeSolvimon:
    def __init__(self, lag=0):
        self.lag, self.n = lag, 0
        self.props, self.vals, self.meters = {}, {}, {}
        self.calls, self.stored = [], []

    def add_prop(self, p):
        self.props[p["reference"]] = {"lag_left": 0, **p}
        return self.props[p["reference"]]

    def _id(self, p):
        self.n += 1
        return f"{p}_{self.n}"

    def __call__(self, method, url, headers, body):
        body = json.loads(body) if body else None
        path = url.split("/v1/")[1]
        self.calls.append((method, path, body))
        kind, _, ref = path.partition("/")
        ref = unquote(ref)
        j = lambda status, b: (status, json.dumps(b))  # noqa: E731
        if kind == "events":
            for i, e in enumerate(body["meter_datas"]):
                m = self.meters.get(e["meter_reference"])
                if not m:
                    return j(404, {"type": "INVALID_REQUEST", "code": "RESOURCE_NOT_FOUND", "message": "The requested resource was not found",
                                   "resource_id": e["meter_reference"], "resource_type": "METER"})
                for k, p in enumerate(e["meter_properties"]):
                    prop = self.props.get(p["reference"])
                    if not prop or not any(x["id"] == prop["id"] for x in m["meter_properties"]):
                        return j(400, {"code": "INVALID_FIELD", "field": f"meter_datas.{i}..meter_properties.{k}.reference",
                                       "message": f"Meter Property {p['reference']} " + ("not associated with the given meter" if prop else "not found")})
                    if prop["type"] == "ENUM" and (p["value"] not in prop["enum_values"] or prop["lag_left"] > 0):
                        prop["lag_left"] = max(0, prop["lag_left"] - 1)
                        return j(400, {"code": "INVALID_FIELD", "field": f"meter_datas.{i}..meter_properties.{k}.value",
                                       "message": f"provided value ({p['value']}) is not in the list of possible ENUMs. Choose from the following ENUMs: "
                                       + ", ".join(prop["enum_values"]) + "m" * 6000})
                for k, v in enumerate(e["meter_values"]):
                    val = self.vals.get(v["reference"])
                    if not val or not any(x["id"] == val["id"] for x in m["meter_values"]):
                        return j(400, {"code": "INVALID_FIELD", "field": f"meter_datas.{i}..meter_values.{k}",
                                       "message": f"Meter Value {v['reference']} " + ("not associated with the given meter" if val else "not found")})
            self.stored.extend(body["meter_datas"])
            return j(201, {})
        store = {"meters": self.meters, "meter-properties": self.props, "meter-values": self.vals}[kind]
        if method == "GET":
            return j(200, store[ref]) if ref in store else j(404, {"code": "RESOURCE_NOT_FOUND"})
        if method == "POST":
            if body["reference"] in store:
                return j(400, {"code": "INVALID_FIELD", "field": "reference", "message": "reference already in use"})
            if body.get("type") == "ENUM" and not body.get("enum_values"):
                return j(400, {"field": "enum_values", "message": "empty collection provided, but a value is required"})
            made = {"id": self._id(kind), **body}
            if kind == "meter-properties":
                made = self.add_prop(made)
            else:
                store[body["reference"]] = made
            return j(201, made)
        if method == "PATCH":
            it = store[ref]
            if kind == "meter-properties":
                if "type" not in body:
                    return j(400, {"field": "enum_values", "message": "field can only be set in conjunction with 'type'"})
                if any(v not in body["enum_values"] for v in it["enum_values"]):
                    return j(400, {"message": "Can not remove elements within field"})
                it["lag_left"] = self.lag
                it["enum_values"] = body["enum_values"]
            else:
                it.update(body)
            return j(200, it)
        return j(405, {})

    def changes(self):
        return [f"{m} {p}" for m, p, _ in self.calls if m != "GET" and p != "events/ingest-list"]


def usage(fake, meter=None, errors=None, notices=None, slept=None, **kw):
    return SolvimonUsage("k", "test", request=fake, meter=meter, sleep=(slept.append if slept is not None else lambda s: None),
                         on_error=(errors.append if errors is not None else lambda e: None),
                         on_meter_change=(notices.append if notices is not None else lambda m: None), **kw)


def gen(i, model=None):
    return {**REAL, "id": f"gen-{i}", **({"model": model} if model else {})}


def test_managed_is_the_default_and_cannot_be_named_as_custom():
    assert resolve_meter() is MANAGED and resolve_meter("managed") is MANAGED
    for bad in ("llm_token_usage", {"reference": "llm_token_usage"}):
        with pytest.raises(ValueError, match="managed meter"):
            resolve_meter(bad)
    with pytest.raises(ValueError, match="unknown field colour"):
        resolve_meter({"reference": "x", "properties": {"colour": "c"}})
    with pytest.raises(ValueError, match="can't be left out"):
        resolve_meter({"reference": "x", "values": {"tokens": False}})
    events = response_to_events(REAL, customer="acme")["events"]
    assert to_meter(events, MANAGED, {"app": "web"}) is events


def test_custom_references_left_out_fields_and_own_properties():
    meter = resolve_meter({"reference": "ai_usage", "properties": {"model": "ai_model", "prompt_tokens": False}, "values": {"cost": False}})
    e = to_meter(response_to_events(REAL, customer="acme")["events"], meter, {"app": "web", "team": 7, "skip": None})[0]
    assert e["meter_reference"] == "ai_usage"
    assert [p["reference"] for p in e["meter_properties"]] == ["provider", "ai_model", "service_tier", "token_type", "app", "team"]
    assert e["meter_properties"][-1]["value"] == "7"
    assert [v["reference"] for v in e["meter_values"]] == ["tokens"]


def test_extra_properties_function_and_per_call_properties():
    fake, seen = FakeSolvimon(), []
    u = usage(fake, {"reference": "ai_usage", "extra_properties": lambda info: seen.append(info) or {"region": "eu"}})
    u.track(REAL, customer="acme", properties={"feature": "chat"})
    u.flush()
    assert seen[0]["customer"] == "acme" and seen[0]["model"] == "glm-5.3"
    assert fake.stored[0]["meter_properties"][-2:] == [{"reference": "region", "value": "eu"}, {"reference": "feature", "value": "chat"}]


def test_setup_creates_a_missing_meter_then_sends():
    fake, errors, notices = FakeSolvimon(), [], []
    u = usage(fake, {"reference": "ai_usage", "extra_properties": {"app": "web"}}, errors, notices)
    u.track(REAL, customer="acme")
    u.flush()
    assert errors == [] and len(fake.stored) == 3
    m = fake.meters["ai_usage"]
    assert m["status"] == "ACTIVE" and len(m["meter_properties"]) == 6
    assert all(x["required"] is False for x in m["meter_properties"])
    typ = lambda r: (fake.props.get(r) or fake.vals.get(r))["type"]  # noqa: E731
    assert [typ(r) for r in ("provider", "model", "service_tier", "token_type", "prompt_tokens", "app", "tokens", "cost")] == \
        ["ENUM", "ENUM", "ENUM", "ENUM", "NUMBER", "STRING", "NUMBER", "AMOUNT"]
    assert fake.props["token_type"]["enum_values"] == ["Input", "Output", "Reasoning"]
    assert any("created meter ai_usage" in n for n in notices)


def test_setup_adds_a_missing_property_keeping_the_rest():
    fake = FakeSolvimon()
    v1 = {"reference": "ai_usage", "values": {"cost": False},
          "properties": {"provider": False, "service_tier": False, "token_type": False, "prompt_tokens": False}}
    u = usage(fake, v1)
    u.track(REAL, customer="acme")
    u.flush()
    before = list(fake.meters["ai_usage"]["meter_properties"])
    v2 = {**v1, "properties": {"provider": False, "service_tier": False, "prompt_tokens": False}}
    u2 = usage(fake, v2)
    u2.track(gen(2), customer="acme")
    u2.flush()
    after = fake.meters["ai_usage"]["meter_properties"]
    assert len(fake.stored) == 6 and after[:1] == before
    assert after[1] == {"id": fake.props["token_type"]["id"], "required": False}


def test_auto_enum_adds_new_values_in_one_update_and_waits():
    fake, slept = FakeSolvimon(lag=2), []
    fake.add_prop({"id": "p_model", "reference": "model", "type": "ENUM", "enum_values": ["glm-5.3"]})
    u = usage(fake, {"reference": "ai_usage"}, slept=slept)
    u.track(REAL, customer="acme")
    u.flush()
    u.track(gen(2, "openai/gpt-7-preview"), customer="acme")
    u.track(gen(3, "openai/gpt-7-mini"), customer="acme")
    u.flush()
    assert fake.props["model"]["enum_values"] == ["glm-5.3", "gpt-7-preview", "gpt-7-mini"]
    patches = [b for m, p, b in fake.calls if m == "PATCH" and p == "meter-properties/model"]
    assert len(patches) == 1 and patches[0]["type"] == "ENUM"
    assert len(fake.stored) == 9
    assert slept[-3:] == [1, 1, 2]


def test_auto_enum_and_setup_off_drop_and_change_nothing():
    fake, errors = FakeSolvimon(), []
    fake.add_prop({"id": "p_model", "reference": "model", "type": "ENUM", "enum_values": ["glm-5.3"]})
    u = usage(fake, {"reference": "ai_usage"})
    u.track(REAL, customer="acme")
    u.flush()
    off = usage(fake, {"reference": "ai_usage", "auto_enum": False}, errors)
    off.track(gen(2, "openai/gpt-7-preview"), customer="acme")
    off.track(gen(3), customer="acme")
    off.flush()
    assert fake.props["model"]["enum_values"] == ["glm-5.3"]
    dropped = [e for e in errors if getattr(e, "events", None)]
    assert len(dropped) == 1 and len(dropped[0].events) == 3 and len(fake.stored) == 6

    none, errs = FakeSolvimon(), []
    nosetup = usage(none, {"reference": "ai_usage", "setup": False}, errs)
    nosetup.track(REAL, customer="acme")
    nosetup.flush()
    assert none.changes() == []
    assert len(errs) == 1 and "404" in str(errs[0]) and len(errs[0].events) == 3


def test_managed_meter_properties_are_never_changed():
    fake, errors = FakeSolvimon(), []
    llm_model = fake.add_prop({"id": "p_llm_model", "reference": "llm_model", "type": "ENUM", "enum_values": ["glm-5.3"]})
    fake.meters["llm_token_usage"] = {"id": "m", "reference": "llm_token_usage", "meter_properties": [{"id": "p_llm_model", "required": True}], "meter_values": []}
    u = usage(fake, {"reference": "ai_usage", "properties": {"model": "llm_model"}}, errors)
    u.track(REAL, customer="acme")
    u.flush()
    u.track(gen(2, "openai/gpt-7-preview"), customer="acme")
    u.flush()
    assert llm_model["enum_values"] == ["glm-5.3"]
    assert any("managed meter" in str(e) for e in errors)
    assert any(len(getattr(e, "events", [])) == 3 for e in errors)
    assert not [p for m, p, _ in fake.calls if m == "PATCH" and "llm_" in p]


def test_managed_mode_only_calls_ingest():
    fake, errors = FakeSolvimon(), []
    u = usage(fake, None, errors)
    u.track(REAL, customer="acme")
    u.flush()
    assert [p for _, p, _ in fake.calls] == ["events/ingest-list"] and len(errors) == 1


def test_a_change_never_accepted_is_given_up():
    fake, errors = FakeSolvimon(lag=99), []
    fake.add_prop({"id": "p_model", "reference": "model", "type": "ENUM", "enum_values": ["glm-5.3"]})
    u = usage(fake, {"reference": "ai_usage"}, errors)
    u.track(REAL, customer="acme")
    u.flush()
    u.track(gen(2, "openai/gpt-7-preview"), customer="acme")
    u.flush()
    assert len([1 for _, p, _ in fake.calls if p == "events/ingest-list"]) <= 12
    assert len(errors[-1].events) == 3
