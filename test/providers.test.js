// Every supported API: the shared fixtures, then the real provider SDKs with their HTTP mocked, so the
// wrapper is tested against the clients users actually have (normal calls, streams, helper methods).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { Mistral } from "@mistralai/mistralai";
import { HTTPClient } from "@mistralai/mistralai/lib/http.js";
import { BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import { withSolvimon, withCustomer, responseToEvents, detectApi, providerOfBaseUrl, bedrockModel } from "../src/index.js";

const { cases } = JSON.parse(readFileSync(new URL("./fixtures/providers.json", import.meta.url)));
const fixture = (name) => cases.find((c) => c.name === name);
const byType = (events) => Object.fromEntries(events.map((e) => [e.meter_properties[3].value, Number(e.meter_values[0].number)]));
const prop = (e, i) => e.meter_properties[i].value;

for (const c of cases) {
  test(`fixture: ${c.name}`, () => {
    const { events, warning } = responseToEvents(c.response, { customer: "acme", api: c.api, ...c.ctx });
    assert.equal(warning, undefined);
    const x = c.expected;
    assert.deepEqual(byType(events), x.types);
    for (const e of events) {
      assert.equal(e.reference, `${x.reference}-${prop(e, 3).toLowerCase().replace(/ /g, "-")}`);
      assert.deepEqual([prop(e, 0), prop(e, 1), prop(e, 2), prop(e, 4)], [x.provider, x.model, x.tier, String(x.promptTokens)]);
      if (x.timestamp) assert.equal(e.timestamp, x.timestamp);
      if (x.cost) assert.equal(e.meter_values[1].amount.quantity, x.cost[prop(e, 3)]);
      else assert.equal(e.meter_values.length, 1);
    }
  });
}

test("detects the provider of OpenAI-compatible base URLs", () => {
  assert.equal(providerOfBaseUrl("https://openrouter.ai/api/v1"), "openrouter");
  assert.equal(providerOfBaseUrl("https://api.openai.com/v1"), "openai");
  assert.equal(providerOfBaseUrl("https://my-co.openai.azure.com/openai/v1"), "openai");
  assert.equal(providerOfBaseUrl("https://api.x.ai/v1"), "xai");
  assert.equal(providerOfBaseUrl("https://api.deepseek.com"), "deepseek");
  assert.equal(providerOfBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai/"), "google");
  assert.equal(providerOfBaseUrl("https://api.groq.com/openai/v1"), undefined);
});

test("bedrock model ids", () => {
  assert.equal(bedrockModel("anthropic.claude-sonnet-5-5-20261001-v1:0"), "anthropic/claude-sonnet-5-5-20261001-v1");
  assert.equal(bedrockModel("eu.anthropic.claude-sonnet-5-5-20261001-v1:0"), "anthropic/claude-sonnet-5-5-20261001-v1");
  assert.equal(bedrockModel("arn:aws:bedrock:us-east-1::foundation-model/meta.llama4-maverick-17b-instruct-v1:0"), "meta/llama4-maverick-17b-instruct-v1");
  assert.equal(bedrockModel("arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0"), "amazon/nova-pro-v1");
  assert.equal(bedrockModel("arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3"), undefined);
  assert.equal(bedrockModel("anthropic/claude-opus-5-5"), "anthropic/claude-opus-5-5");
});

test("unknown host without a provider option: a warning, nothing sent", () => {
  const { events, warning } = responseToEvents(fixture("mistral chat completion").response, { customer: "c", api: "openai" });
  assert.equal(events.length, 0);
  assert.match(warning, /provider option/);
});

// ---- real SDK clients, HTTP mocked ----

function solvimonFetch() {
  const calls = [];
  const fn = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); };
  const events = () => calls.flatMap((c) => c.meter_datas);
  return Object.assign(fn, { calls, events });
}
const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
const sse = (items, { done = false, named = false } = {}) => new Response(
  items.map((d) => `${named ? `event: ${d.type}\n` : ""}data: ${JSON.stringify(d)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""),
  { status: 200, headers: { "content-type": "text/event-stream" } },
);
function providerFetch(respond) {
  const seen = [];
  const fn = async (input, init = {}) => {
    // Mistral's fetcher gets a Request; the others get (url, init).
    const isReq = typeof input === "object" && input && "url" in input && typeof input.text === "function";
    const url = isReq ? input.url : String(input);
    const raw = isReq ? await input.text() : init.body;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ url, body });
    return respond(url, body);
  };
  return Object.assign(fn, { seen });
}
const opts = (fetch, extra = {}) => ({ apiKey: "sk", environment: "test", fetch, onError: (e) => { throw e; }, ...extra });

test("openai: chat, streamed chat and responses through the real client; withResponse still works", async () => {
  const chat = fixture("openai chat completion").response;
  const resp = fixture("openai responses").response;
  const pf = providerFetch((url, body) => {
    if (url.endsWith("/responses")) return json(resp);
    if (!body.stream) return json(chat, { "x-request-id": "req_1" });
    return sse([
      { id: "chatcmpl-S1", object: "chat.completion.chunk", created: 1797600000, model: "gpt-5.5-2026-11-20", choices: [{ index: 0, delta: { content: "Hi" } }] },
      { id: "chatcmpl-S1", object: "chat.completion.chunk", created: 1797600000, model: "gpt-5.5-2026-11-20", choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } },
    ], { done: true });
  });
  const sf = solvimonFetch();
  const client = withSolvimon(new OpenAI({ apiKey: "x", fetch: pf }), opts(sf));
  assert.equal(detectApi(new OpenAI({ apiKey: "x" })), "openai");

  const { data, response } = await client.chat.completions.create({ model: "gpt-5.5", messages: [], user: "u1" }).withResponse();
  assert.equal(data.id, chat.id);
  assert.equal(response.headers.get("x-request-id"), "req_1");

  const stream = await client.chat.completions.create({ model: "gpt-5.5", messages: [], stream: true, safety_identifier: "u2" });
  let text = "";
  for await (const ch of stream) text += ch.choices[0]?.delta?.content ?? "";
  assert.equal(text, "Hi");
  assert.deepEqual(pf.seen[1].body.stream_options, { include_usage: true });

  await client.responses.create({ model: "gpt-5.5-pro", input: "hi", user: "u3" });
  await client.solvimon.flush();

  const ev = sf.events();
  const refs = ev.map((e) => e.reference);
  assert.ok(refs.includes("openai-chatcmpl-DA3kq9Rz-cached-input"));
  assert.ok(refs.includes("openai-chatcmpl-S1-input"));
  assert.ok(refs.includes("openai-resp_0a1b2c-reasoning"));
  assert.deepEqual([...new Set(ev.map((e) => e.customer_reference))].sort(), ["u1", "u2", "u3"]);
});

test("openai client on another host: provider from the base URL, or the provider option", async () => {
  const chat = fixture("deepseek through the openai client").response;
  const sf = solvimonFetch();
  const ds = withSolvimon(new OpenAI({ apiKey: "x", baseURL: "https://api.deepseek.com", fetch: providerFetch(() => json(chat)) }), opts(sf));
  await ds.chat.completions.create({ model: "deepseek-chat", messages: [], user: "c" });
  const groq = withSolvimon(new OpenAI({ apiKey: "x", baseURL: "https://api.groq.com/openai/v1", fetch: providerFetch(() => json({ ...chat, id: "g1", model: "deepseek-chat" })) }),
    opts(sf, { provider: "deepseek" }));
  await groq.chat.completions.create({ model: "deepseek-chat", messages: [], user: "c" });
  await ds.solvimon.flush();
  await groq.solvimon.flush();
  assert.deepEqual([...new Set(sf.events().map((e) => e.reference.split("-").slice(0, 2).join("-")))].sort(), ["deepseek-8f2e0c51", "deepseek-g1"]);
});

test("anthropic: create, streamed create and messages.stream() are each tracked once", async () => {
  const msg = fixture("anthropic message with 5m and 1h cache writes").response;
  const streamEvents = (id) => [
    { type: "message_start", message: { id, type: "message", role: "assistant", model: "claude-sonnet-5-5-20261001", content: [], stop_reason: null,
      usage: { input_tokens: 25, cache_creation_input_tokens: 0, cache_read_input_tokens: 12000, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 77 } },
    { type: "message_stop" },
  ];
  let n = 0;
  const pf = providerFetch((url, body) => (body.stream ? sse(streamEvents(`msg_S${++n}`), { named: true }) : json(msg)));
  const sf = solvimonFetch();
  const client = withSolvimon(new Anthropic({ apiKey: "x", fetch: pf }), opts(sf));

  await client.messages.create({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [], metadata: { user_id: "acct-a" } });
  const s = await client.messages.create({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [], stream: true, metadata: { user_id: "acct-b" } });
  for await (const _ of s);
  const helper = client.messages.stream({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [], metadata: { user_id: "acct-c" } });
  const final = await helper.finalMessage();
  assert.equal(final.content[0].text, "Hi");
  await client.solvimon.flush();

  const ev = sf.events();
  const out = (id) => ev.find((e) => e.reference === `anthropic-${id}-output`);
  assert.equal(out("msg_S1").meter_values[0].number, "77"); // the last message_delta's count, not message_start's
  assert.equal(out("msg_S1").customer_reference, "acct-b");
  assert.equal(out("msg_S2").customer_reference, "acct-c");
  assert.equal(ev.filter((e) => e.reference.startsWith("anthropic-msg_S2")).length, 3); // input, cached input, output: once
  assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith(`anthropic-${msg.id}`))), fixture("anthropic message with 5m and 1h cache writes").expected.types);
});

test("gemini: generateContent and generateContentStream with withCustomer()", async () => {
  const res = fixture("gemini generateContent with thoughts, cache and tool results").response;
  const realFetch = globalThis.fetch;
  const pf = providerFetch((url) => url.includes("streamGenerateContent")
    ? sse([
      { candidates: [{ content: { role: "model", parts: [{ text: "H" }] } }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 1 }, modelVersion: "gemini-3.5-flash", responseId: "strm1" },
      { candidates: [{ content: { role: "model", parts: [{ text: "i" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 }, modelVersion: "gemini-3.5-flash", responseId: "strm1" },
    ])
    : json(res));
  globalThis.fetch = pf;
  try {
    const sf = solvimonFetch();
    const client = withSolvimon(new GoogleGenAI({ apiKey: "x" }), opts(sf));
    assert.equal(detectApi(new GoogleGenAI({ apiKey: "x" })), "gemini");
    await withCustomer("acct-g", async () => {
      const r = await client.models.generateContent({ model: "gemini-3.5-flash", contents: "hi" });
      assert.equal(r.text, "Hi");
      let text = "";
      for await (const ch of await client.models.generateContentStream({ model: "gemini-3.5-flash", contents: "hi" })) text += ch.text;
      assert.equal(text, "Hi");
    });
    await client.solvimon.flush();
    const ev = sf.events();
    assert.ok(ev.every((e) => e.customer_reference === "acct-g"));
    assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith("google-strm1"))), { Input: 8, Output: 2 });
    assert.equal(ev.filter((e) => e.reference.startsWith("google-kZ5")).length, 4);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("mistral: complete and stream", async () => {
  const res = fixture("mistral chat completion").response;
  const pf = providerFetch((url, body) => body.stream
    ? sse([
      { id: "cmpl-s1", object: "chat.completion.chunk", created: 1797600000, model: "mistral-large-2512", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }] },
      { id: "cmpl-s1", object: "chat.completion.chunk", created: 1797600000, model: "mistral-large-2512", choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
    ], { done: true })
    : json(res));
  const sf = solvimonFetch();
  const client = withSolvimon(new Mistral({ apiKey: "x", httpClient: new HTTPClient({ fetcher: pf }) }), opts(sf, { defaultCustomer: "acct-m" }));
  const r = await client.chat.complete({ model: "mistral-large-2512", messages: [{ role: "user", content: "hi" }] });
  assert.equal(r.id, res.id);
  for await (const _ of await client.chat.stream({ model: "mistral-large-2512", messages: [{ role: "user", content: "hi" }] }));
  await client.solvimon.flush();
  const ev = sf.events();
  assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith("mistral-cmpl-s1"))), { Input: 7, Output: 2 });
  assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith("mistral-cmpl-e5"))), { Input: 40, Output: 12 });
});

test("bedrock: Converse through the real client, ConverseStream, other commands untouched", async () => {
  const res = fixture("bedrock converse, cross-region profile, cache writes by ttl").response;
  const { $metadata, ...wire } = res;
  const handler = {
    async handle(req) {
      return { response: { statusCode: 200, headers: { "content-type": "application/json", "x-amzn-requestid": $metadata.requestId },
        body: Readable.from([Buffer.from(JSON.stringify(wire))]) } };
    },
  };
  const sf = solvimonFetch();
  const raw = new BedrockRuntimeClient({ region: "us-east-1", credentials: { accessKeyId: "a", secretAccessKey: "b" }, requestHandler: handler });
  assert.equal(detectApi(raw), "bedrock");
  const client = withSolvimon(raw, opts(sf, { customer: "acct-b" }));
  const out = await client.send(new ConverseCommand({ modelId: "us.anthropic.claude-haiku-5-5-20261101-v1:0", messages: [] }));
  assert.equal(out.output.message.content[0].text, "Hi");

  // ConverseStream: its event-stream framing is the AWS SDK's business; a fake send() gives the decoded events.
  const fake = Object.assign(Object.create(null), {
    middlewareStack: {},
    async send(cmd) {
      return { $metadata: { requestId: "rs-1" }, stream: (async function* () {
        yield { messageStart: { role: "assistant" } };
        yield { contentBlockDelta: { delta: { text: "Hi" } } };
        yield { metadata: { usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 }, metrics: { latencyMs: 5 } } };
      })() };
    },
  });
  const sc = withSolvimon(fake, opts(sf, { customer: "acct-b" }));
  const so = await sc.send(new ConverseStreamCommand({ modelId: "amazon.nova-pro-v1:0", messages: [] }));
  for await (const _ of so.stream);
  await client.solvimon.flush();
  await sc.solvimon.flush();
  const ev = sf.events();
  assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith("bedrock-5f1c"))), fixture("bedrock converse, cross-region profile, cache writes by ttl").expected.types);
  assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith("bedrock-rs-1"))), { Input: 11, Output: 3 });
  assert.equal(prop(ev.find((e) => e.reference.startsWith("bedrock-rs-1")), 1), "nova-pro-v1");
});

test("a provider error reaches the caller unchanged, and nothing is tracked", async () => {
  const sf = solvimonFetch();
  const client = withSolvimon(new Anthropic({ apiKey: "x", maxRetries: 0, fetch: async () => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad" } }), { status: 400, headers: { "content-type": "application/json" } }) }), opts(sf));
  await assert.rejects(client.messages.create({ model: "m", max_tokens: 1, messages: [] }), (e) => e.status === 400);
  await client.solvimon.flush();
  assert.equal(sf.calls.length, 0);
});

test("provider aliases the card doesn't list resolve to the model they point to", async () => {
  const { resolveModel } = await import("../src/providers.js");
  assert.deepEqual(resolveModel("mistral/ministral-3b-latest"), { provider: "mistral", model: "ministral-3b-2512", known: true });
  assert.deepEqual(resolveModel("mistralai/mistral-large-latest"), { provider: "mistral", model: "mistral-large-4", known: true });
  assert.deepEqual(resolveModel("mistral/ministral-3b-2512"), { provider: "mistral", model: "ministral-3b-2512", known: true });
  assert.equal(resolveModel("mistral/magistral-small-latest").known, false); // points to a model no card lists
});
