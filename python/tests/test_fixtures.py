"""The shared fixtures (test/fixtures/providers.json), which the JS SDK runs too: both SDKs read every API the same."""
import json
from pathlib import Path

import pytest

from solvimon_llm_metering import bedrock_model, provider_of_base_url, response_to_events
from solvimon_llm_metering.providers import MODELS

ROOT = Path(__file__).resolve().parents[2]
CASES = json.loads((ROOT / "test/fixtures/providers.json").read_text())["cases"]


def by_type(events):
    return {e["meter_properties"][3]["value"]: int(e["meter_values"][0]["number"]) for e in events}


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_fixture(case):
    out = response_to_events(case["response"], customer="acme", api=case["api"], **case.get("ctx", {}))
    assert out["warning"] is None
    x = case["expected"]
    assert by_type(out["events"]) == x["types"]
    for e in out["events"]:
        p = [q["value"] for q in e["meter_properties"]]
        assert e["reference"] == f"{x['reference']}-{p[3].lower().replace(' ', '-')}"
        assert [p[0], p[1], p[2], p[4]] == [x["provider"], x["model"], x["tier"], str(x["promptTokens"])]
        if "timestamp" in x:
            assert e["timestamp"] == x["timestamp"]
        if "cost" in x:
            assert e["meter_values"][1]["amount"]["quantity"] == x["cost"][p[3]]
        else:
            assert len(e["meter_values"]) == 1


def test_model_list_matches_the_js_sdk():
    assert MODELS == json.loads((ROOT / "src/models.json").read_text())


def test_hosts_and_bedrock_ids():
    assert provider_of_base_url("https://openrouter.ai/api/v1") == "openrouter"
    assert provider_of_base_url("https://my-co.openai.azure.com/openai/v1") == "openai"
    assert provider_of_base_url("https://api.groq.com/openai/v1") is None
    assert bedrock_model("eu.anthropic.claude-sonnet-5-5-20261001-v1:0") == "anthropic/claude-sonnet-5-5-20261001-v1"
    assert bedrock_model("arn:aws:bedrock:us-east-1:1:inference-profile/us.amazon.nova-pro-v1:0") == "amazon/nova-pro-v1"
    assert bedrock_model("arn:aws:bedrock:us-east-1:1:application-inference-profile/a1b2") is None


def test_byok_cost_and_relay_parity():
    real = next(c for c in CASES if c["api"] == "openrouter")["response"]
    byok = {**real, "usage": {**real["usage"], "cost": 0.0005, "is_byok": True, "cost_details": {
        "upstream_inference_cost": 0.01, "upstream_inference_prompt_cost": 0.004, "upstream_inference_completions_cost": 0.006}}}
    events = response_to_events(byok, customer="c")["events"]
    total = sum(round(float(e["meter_values"][1]["amount"]["quantity"]) * 1e12) for e in events)
    assert total == 10500000000  # 0.0105 USD exactly


def test_no_customer_and_unknown_provider():
    real = next(c for c in CASES if c["api"] == "openrouter")["response"]
    assert "no customer" in response_to_events(real)["warning"]
    assert "not on the managed rate cards" in response_to_events({**real, "model": "nvidia/x:free"}, customer="c")["warning"]


def test_provider_aliases_resolve_to_the_card_model():
    from solvimon_llm_metering.providers import resolve_model
    assert resolve_model("mistral/ministral-3b-latest") == {"provider": "mistral", "model": "ministral-3b-2512", "known": True}
    assert resolve_model("mistralai/mistral-large-latest")["model"] == "mistral-large-4"
    assert resolve_model("mistral/ministral-3b-2512")["model"] == "ministral-3b-2512"
    assert resolve_model("mistral/magistral-small-latest")["known"] is False
