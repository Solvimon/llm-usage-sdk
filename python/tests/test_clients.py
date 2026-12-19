"""with_solvimon against the real provider SDKs, their HTTP mocked: normal calls, streams, async clients."""
import json
from pathlib import Path

import boto3
import httpx
import httpx2  # anthropic's HTTP client
import pytest
from botocore.stub import Stubber

import anthropic
import openai
from google import genai
from google.genai import types as gtypes
from mistralai.client import Mistral

from solvimon_llm_metering import SolvimonUsage, detect_api, with_customer, with_solvimon

ROOT = Path(__file__).resolve().parents[2]
CASES = {c["name"]: c for c in json.loads((ROOT / "test/fixtures/providers.json").read_text())["cases"]}


class Sink:
    """A SolvimonUsage whose HTTP posts land in a list."""

    def __init__(self, **kw):
        self.posts = []

        def post(url, headers, body):
            self.posts.append(json.loads(body))
            return 200, ""

        def fail(e):
            raise e
        self.usage = SolvimonUsage("sk", "test", post=post, on_error=fail, **kw)

    def events(self, prefix=""):
        self.usage.flush()
        return [e for p in self.posts for e in p["meter_datas"] if e["reference"].startswith(prefix)]


def by_type(events):
    return {e["meter_properties"][3]["value"]: int(e["meter_values"][0]["number"]) for e in events}


def sse(items, done=False, named=False):
    body = "".join((f"event: {d['type']}\n" if named else "") + f"data: {json.dumps(d)}\n\n" for d in items)
    return httpx.Response(200, text=body + ("data: [DONE]\n\n" if done else ""), headers={"content-type": "text/event-stream"})


def handler(fn, hx=httpx):
    seen = []

    def handle(request):
        body = json.loads(request.content) if request.content else None
        seen.append((str(request.url), body))
        r = fn(str(request.url), body)
        return r if hx is httpx else hx.Response(r.status_code, content=r.content, headers=dict(r.headers))
    handle.seen = seen
    return handle


OPENAI_STREAM = [
    {"id": "chatcmpl-S1", "object": "chat.completion.chunk", "created": 1797600000, "model": "gpt-5.5-2026-11-20",
     "choices": [{"index": 0, "delta": {"content": "Hi"}}]},
    {"id": "chatcmpl-S1", "object": "chat.completion.chunk", "created": 1797600000, "model": "gpt-5.5-2026-11-20",
     "choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 4}},
]


def openai_route(url, body):
    if url.endswith("/responses"):
        return httpx.Response(200, json=CASES["openai responses"]["response"])
    if body.get("stream"):
        return sse(OPENAI_STREAM, done=True)
    return httpx.Response(200, json=CASES["openai chat completion"]["response"])


def test_openai_sync():
    h = handler(openai_route)
    sink = Sink()
    client = with_solvimon(openai.OpenAI(api_key="x", http_client=httpx.Client(transport=httpx.MockTransport(h))), usage=sink.usage)
    assert detect_api(openai.OpenAI(api_key="x")) == "openai"
    assert client.solvimon is sink.usage

    client.chat.completions.create(model="gpt-5.5", messages=[], user="u1")
    text = "".join(c.choices[0].delta.content or "" for c in client.chat.completions.create(
        model="gpt-5.5", messages=[], stream=True, safety_identifier="u2") if c.choices)
    assert text == "Hi"
    assert h.seen[1][1]["stream_options"] == {"include_usage": True}
    client.responses.create(model="gpt-5.5-pro", input="hi", user="u3")

    ev = sink.events()
    refs = {e["reference"] for e in ev}
    assert {"openai-chatcmpl-DA3kq9Rz-cached-input", "openai-chatcmpl-S1-input", "openai-resp_0a1b2c-reasoning"} <= refs
    assert {e["customer_reference"] for e in ev} == {"u1", "u2", "u3"}


async def test_openai_async_and_openrouter():
    real = CASES["openrouter chat completion"]["response"]
    sink = Sink()
    client = with_solvimon(openai.AsyncOpenAI(api_key="x", base_url="https://openrouter.ai/api/v1",
                                              http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler(lambda u, b: httpx.Response(200, json=real))))),
                           usage=sink.usage)
    with with_customer("acct-or"):
        res = await client.chat.completions.create(model="z-ai/glm-5.3:free", messages=[])
    assert res.id == real["id"]
    ev = sink.events()
    assert sorted(e["reference"] for e in ev) == [
        "or-gen-1797602928-UQFSBOeUVwbL8qQgl6Gi-input", "or-gen-1797602928-UQFSBOeUVwbL8qQgl6Gi-output",
        "or-gen-1797602928-UQFSBOeUVwbL8qQgl6Gi-reasoning"]  # the relay's references
    assert {e["meter_values"][1]["amount"]["quantity"] for e in ev} == {"0.000016", "0.000009", "0.000089"}
    assert {e["customer_reference"] for e in ev} == {"acct-or"}


async def test_openai_async_stream():
    sink = Sink()
    client = with_solvimon(openai.AsyncOpenAI(api_key="x", http_client=httpx.AsyncClient(
        transport=httpx.MockTransport(handler(openai_route)))), usage=sink.usage, customer="acct-s")
    stream = await client.chat.completions.create(model="gpt-5.5", messages=[], stream=True)
    async for _ in stream:
        pass
    assert by_type(sink.events("openai-chatcmpl-S1")) == {"Input": 10, "Output": 4}


def anthropic_events(mid):
    return [
        {"type": "message_start", "message": {"id": mid, "type": "message", "role": "assistant", "model": "claude-sonnet-5-5-20261001",
                                              "content": [], "stop_reason": None, "stop_sequence": None,
                                              "usage": {"input_tokens": 25, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 12000, "output_tokens": 1}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Hi"}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 77}},
        {"type": "message_stop"},
    ]


def anthropic_route():
    n = {"i": 0}

    def route(url, body):
        if body.get("stream"):
            n["i"] += 1
            return sse(anthropic_events(f"msg_S{n['i']}"), named=True)
        return httpx.Response(200, json=CASES["anthropic message with 5m and 1h cache writes"]["response"])
    return route


def test_anthropic_sync():
    sink = Sink()
    client = with_solvimon(anthropic.Anthropic(api_key="x", http_client=httpx2.Client(transport=httpx2.MockTransport(handler(anthropic_route(), httpx2)))), usage=sink.usage)
    msg = CASES["anthropic message with 5m and 1h cache writes"]
    client.messages.create(model="claude-sonnet-5-5", max_tokens=10, messages=[], metadata={"user_id": "acct-a"})
    for _ in client.messages.create(model="claude-sonnet-5-5", max_tokens=10, messages=[], stream=True, metadata={"user_id": "acct-b"}):
        pass
    with client.messages.stream(model="claude-sonnet-5-5", max_tokens=10, messages=[], metadata={"user_id": "acct-c"}) as s:
        assert "".join(s.text_stream) == "Hi"
    ev = sink.events()
    out = {e["reference"]: e for e in ev}
    assert out["anthropic-msg_S1-output"]["meter_values"][0]["number"] == "77"
    assert out["anthropic-msg_S1-output"]["customer_reference"] == "acct-b"
    assert out["anthropic-msg_S2-output"]["meter_values"][0]["number"] == "77"
    assert out["anthropic-msg_S2-output"]["customer_reference"] == "acct-c"
    assert len([e for e in ev if e["reference"].startswith("anthropic-msg_S2")]) == 3  # once
    assert by_type([e for e in ev if e["reference"].startswith(msg["expected"]["reference"])]) == msg["expected"]["types"]


async def test_anthropic_async_stream_helper():
    sink = Sink()
    client = with_solvimon(anthropic.AsyncAnthropic(api_key="x", http_client=httpx2.AsyncClient(
        transport=httpx2.MockTransport(handler(anthropic_route(), httpx2)))), usage=sink.usage, customer="acct-x")
    async with client.messages.stream(model="claude-sonnet-5-5", max_tokens=10, messages=[]) as s:
        final = await s.get_final_message()
    assert final.content[0].text == "Hi"
    assert by_type(sink.events("anthropic-msg_S1")) == {"Input": 25, "Cached Input": 12000, "Output": 77}


def gemini_route(url, body):
    if "streamGenerateContent" in url:
        return sse([
            {"candidates": [{"content": {"role": "model", "parts": [{"text": "H"}]}}], "usageMetadata": {"promptTokenCount": 8, "candidatesTokenCount": 1},
             "modelVersion": "gemini-3.5-flash", "responseId": "strm1"},
            {"candidates": [{"content": {"role": "model", "parts": [{"text": "i"}]}, "finishReason": "STOP"}],
             "usageMetadata": {"promptTokenCount": 8, "candidatesTokenCount": 2, "totalTokenCount": 10}, "modelVersion": "gemini-3.5-flash", "responseId": "strm1"},
        ])
    return httpx.Response(200, json=CASES["gemini generateContent with thoughts, cache and tool results"]["response"])


def test_gemini_sync_stream_and_chats():
    sink = Sink()
    client = with_solvimon(genai.Client(api_key="x", http_options=gtypes.HttpOptions(
        httpx_client=httpx.Client(transport=httpx.MockTransport(handler(gemini_route))))), usage=sink.usage)
    with with_customer("acct-g"):
        assert client.models.generate_content(model="gemini-3.5-flash", contents="hi").text == "Hi"
        assert "".join(c.text for c in client.models.generate_content_stream(model="gemini-3.5-flash", contents="hi")) == "Hi"
        chat = client.chats.create(model="gemini-3.5-flash")
        chat.send_message("hi")
    ev = sink.events()
    assert {e["customer_reference"] for e in ev} == {"acct-g"}
    x = CASES["gemini generateContent with thoughts, cache and tool results"]["expected"]
    assert by_type([e for e in ev if e["reference"].startswith(x["reference"])]) == x["types"]  # chat repeats the id: deduped by Solvimon
    assert by_type(sink.events("google-strm1")) == {"Input": 8, "Output": 2}
    assert len([e for e in sink.posts[0]["meter_datas"] if e["reference"].startswith(x["reference"])]) == 8  # generate + chat


async def test_gemini_async():
    sink = Sink()
    client = with_solvimon(genai.Client(api_key="x", http_options=gtypes.HttpOptions(
        httpx_async_client=httpx.AsyncClient(transport=httpx.MockTransport(handler(gemini_route))))), usage=sink.usage, default_customer=None, customer="acct-ga")
    await client.aio.models.generate_content(model="gemini-3.5-flash", contents="hi")
    async for _ in await client.aio.models.generate_content_stream(model="gemini-3.5-flash", contents="hi"):
        pass
    assert len(sink.events("google-kZ5")) == 4
    assert by_type(sink.events("google-strm1")) == {"Input": 8, "Output": 2}


MISTRAL_STREAM = [
    {"id": "cmpl-s1", "object": "chat.completion.chunk", "created": 1797600000, "model": "mistral-large-2512",
     "choices": [{"index": 0, "delta": {"role": "assistant", "content": "Hi"}, "finish_reason": None}]},
    {"id": "cmpl-s1", "object": "chat.completion.chunk", "created": 1797600000, "model": "mistral-large-2512",
     "choices": [{"index": 0, "delta": {"content": ""}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 7, "completion_tokens": 2, "total_tokens": 9}},
]


def mistral_route(url, body):
    if body.get("stream"):
        return sse(MISTRAL_STREAM, done=True)
    return httpx.Response(200, json=CASES["mistral chat completion"]["response"])


async def test_mistral_sync_and_async():
    sink = Sink(default_customer="acct-m")
    client = with_solvimon(Mistral(api_key="x", client=httpx.Client(transport=httpx.MockTransport(handler(mistral_route))),
                                   async_client=httpx.AsyncClient(transport=httpx.MockTransport(handler(mistral_route)))), usage=sink.usage)
    assert detect_api(client) == "mistral"
    client.chat.complete(model="mistral-large-2512", messages=[{"role": "user", "content": "hi"}])
    for _ in client.chat.stream(model="mistral-large-2512", messages=[{"role": "user", "content": "hi"}]):
        pass
    await client.chat.complete_async(model="mistral-large-2512", messages=[{"role": "user", "content": "hi"}])
    async for _ in await client.chat.stream_async(model="mistral-large-2512", messages=[{"role": "user", "content": "hi"}]):
        pass
    assert by_type(sink.events("mistral-cmpl-e5")) == {"Input": 40, "Output": 12}
    assert by_type(sink.events("mistral-cmpl-s1")) == {"Input": 7, "Output": 2}
    assert len(sink.events("mistral-cmpl-s1")) == 4  # sync and async stream, same id: Solvimon keeps one


def test_bedrock_converse_and_stream():
    case = CASES["bedrock converse, cross-region profile, cache writes by ttl"]
    raw = boto3.client("bedrock-runtime", region_name="us-east-1", aws_access_key_id="a", aws_secret_access_key="b")
    assert detect_api(raw) == "bedrock"
    stub = Stubber(raw)
    resp = {k: v for k, v in case["response"].items() if k != "$metadata"}
    resp["ResponseMetadata"] = {"RequestId": case["response"]["$metadata"]["requestId"], "HTTPStatusCode": 200}
    stub.add_response("converse", resp, {"modelId": case["ctx"]["model"], "messages": []})
    stub.activate()
    # converse_stream's event-stream framing is botocore's business: stand in for it with decoded events.
    raw.converse_stream = lambda **kw: {"ResponseMetadata": {"RequestId": "rs-1"}, "stream": iter([
        {"messageStart": {"role": "assistant"}}, {"contentBlockDelta": {"delta": {"text": "Hi"}}},
        {"metadata": {"usage": {"inputTokens": 11, "outputTokens": 3, "totalTokens": 14}, "metrics": {"latencyMs": 5}}}])}
    sink = Sink()
    client = with_solvimon(raw, usage=sink.usage, customer="acct-b")
    out = client.converse(modelId=case["ctx"]["model"], messages=[])
    assert out["output"]["message"]["content"][0]["text"] == "Hi"
    for _ in client.converse_stream(modelId="amazon.nova-pro-v1:0", messages=[])["stream"]:
        pass
    assert by_type(sink.events("bedrock-5f1c")) == case["expected"]["types"]
    ev = sink.events("bedrock-rs-1")
    assert by_type(ev) == {"Input": 11, "Output": 3}
    assert ev[0]["meter_properties"][1]["value"] == "nova-pro-v1"


def test_provider_error_reaches_the_caller_and_nothing_is_tracked():
    sink = Sink()
    bad = httpx2.MockTransport(lambda r: httpx2.Response(400, json={"type": "error", "error": {"type": "invalid_request_error", "message": "bad"}}))
    client = with_solvimon(anthropic.Anthropic(api_key="x", max_retries=0, http_client=httpx2.Client(transport=bad)), usage=sink.usage)
    with pytest.raises(anthropic.BadRequestError):
        client.messages.create(model="m", max_tokens=1, messages=[])
    assert sink.events() == []


def test_wrapping_twice_does_not_double_count():
    sink = Sink()
    raw = anthropic.Anthropic(api_key="x", http_client=httpx2.Client(transport=httpx2.MockTransport(handler(anthropic_route(), httpx2))))
    client = with_solvimon(with_solvimon(raw, usage=sink.usage), usage=sink.usage)
    client.messages.create(model="claude-sonnet-5-5", max_tokens=10, messages=[], metadata={"user_id": "a"})
    assert len(sink.events()) == 5
