import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { toEvents, resolveModel, tokenTypes } from "../src/map.js";
import { handle } from "../src/worker.js";

const load = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const prop = (e, r) => e.meter_properties.find((p) => p.reference === r).value;
const byType = (events) => Object.fromEntries(events.map((e) => [prop(e, "llm_token_type"), Number(e.meter_values[0].number)]));

test("maps OpenRouter model slugs to rate card names", () => {
  assert.deepEqual(resolveModel("anthropic/claude-opus-5.5"), { provider: "anthropic", model: "claude-opus-5-5", known: true });
  assert.deepEqual(resolveModel("openai/gpt-5.4"), { provider: "openai", model: "gpt-5.4", known: true });
  assert.deepEqual(resolveModel("x-ai/grok-4.7:online"), { provider: "xai", model: "grok-4.7", known: true });
  assert.deepEqual(resolveModel("z-ai/glm-5.3:free"), { provider: "zai", model: "glm-5.3", known: true });
  assert.deepEqual(resolveModel("anthropic/claude-opus-5-5-20261101"), { provider: "anthropic", model: "claude-opus-5-5", known: true });
  assert.equal(resolveModel("nvidia/nemotron-3.5-lightning:free").provider, undefined);
  assert.equal(resolveModel("anthropic/claude-new-9").known, false);
});

test("splits tokens without counting cached, cache-write or reasoning tokens twice", () => {
  const { events, skipped } = toEvents(load("sample-genai.json"));
  assert.deepEqual(skipped, []);
  assert.deepEqual(byType(events), {
    Input: 3000, "Cached Input": 8000, "Cache Write": 600, "Cache Write 1h": 400, Output: 1250, Reasoning: 600,
  });
  const e = events[0];
  assert.equal(e.customer_reference, "acme-corp");
  assert.equal(prop(e, "llm_provider"), "anthropic");
  assert.equal(prop(e, "llm_model"), "claude-opus-5-5");
  assert.equal(prop(e, "llm_service_tier"), "Standard");
  assert.equal(prop(e, "llm_prompt_tokens"), "12000");
  assert.equal(e.timestamp, "2026-12-18T11:50:04Z");
});

test("uses only the root span of a trace, with stable references", () => {
  const { events } = toEvents(load("sample-genai.json"));
  assert.equal(new Set(events.map((e) => e.reference)).size, events.length);
  assert.ok(events.every((e) => e.reference.startsWith("or-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-")));
  assert.deepEqual(toEvents(load("sample-genai.json")).events, events);
});

test("handles the webhook doc's field names, key-label customers and the flex tier", () => {
  const { events } = toEvents(load("sample-webhook-example.json"), { customers: { "Acme prod": "acme-corp" } });
  assert.deepEqual(byType(events), { Input: 100, Output: 50 });
  assert.equal(events[0].customer_reference, "acme-corp");
  assert.equal(prop(events[0], "llm_model"), "gpt-5.4");
  assert.equal(prop(events[0], "llm_service_tier"), "Flex");
});

test("skips a trace with no customer", () => {
  const { events, skipped } = toEvents(load("sample-webhook-example.json"));
  assert.equal(events.length, 0);
  assert.match(skipped[0].reason, /no customer/);
});

test("cost allocation counts win over gen_ai totals", () => {
  const a = {
    "span.metadata.openrouter_cost_allocation.non_cache_input_tokens": 70,
    "span.metadata.openrouter_cost_allocation.cache_read_input_tokens": 30,
    "span.metadata.openrouter_cost_allocation.input_tokens": 100,
    "span.metadata.openrouter_cost_allocation.output_tokens": 40,
    "gen_ai.usage.input_tokens": 999,
  };
  assert.deepEqual(tokenTypes(a).types, { Input: 70, "Cached Input": 30, "Cache Write": 0, "Cache Write 1h": 0, Output: 40, Reasoning: 0 });
});

test("worker: auth, test connection, ingest and failure", async () => {
  const env = { SOLVIMON_API_KEY: "k", RELAY_TOKEN: "t" };
  const req = (body, headers = {}) => new Request("https://relay/", {
    method: "POST", body, headers: { authorization: "Bearer t", ...headers },
  });
  assert.equal((await handle(req("{}"), { SOLVIMON_API_KEY: "k" })).status, 503);
  assert.equal((await handle(req("{}", { authorization: "Bearer wrong" }), env)).status, 401);
  assert.equal((await handle(req("", { "x-test-connection": "true" }), env)).status, 200);

  const calls = [];
  const ok = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response("[]", { status: 200 }); };
  const res = await handle(req(readFileSync(new URL("sample-genai.json", import.meta.url), "utf8")), env, ok);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).events, 6);
  assert.equal(calls[0].url, "https://test.api.solvimon.com/v1/events/ingest-list");
  assert.equal(calls[0].body.meter_datas.length, 6);

  const fail = async () => new Response("bad", { status: 400 });
  assert.equal((await handle(req(readFileSync(new URL("sample-genai.json", import.meta.url), "utf8")), env, fail)).status, 502);
});

test("real Broadcast trace (z-ai/glm-5.3:free, 2026-12-18)", () => {
  const otlp = JSON.parse(readFileSync(new URL("sample-broadcast-real.json", import.meta.url), "utf8"));
  const { events, skipped } = toEvents(otlp);
  assert.deepEqual(skipped, []);
  const byType = Object.fromEntries(events.map((e) => [e.meter_properties[3].value, Number(e.meter_values[0].number)]));
  assert.deepEqual(byType, { Input: 16, Output: 9, Reasoning: 89 });
  assert.equal(events[0].customer_reference, "openrouter-relay-test");
  assert.ok(events.every((e) => e.reference.startsWith("or-gen-1797602928-UQFSBOeUVwbL8qQgl6Gi-")));
  assert.deepEqual(events[0].meter_properties.slice(0, 3).map((p) => p.value), ["zai", "glm-5.3", "Standard"]);
});

test("API key label from a real trace maps to a customer", () => {
  const otlp = JSON.parse(readFileSync(new URL("sample-broadcast-real.json", import.meta.url), "utf8"));
  for (const rs of otlp.resourceSpans) for (const ss of rs.scopeSpans) for (const sp of ss.spans)
    sp.attributes = sp.attributes.filter((a) => a.key !== "user.id" && a.key !== "trace.metadata.openrouter.user_id");
  const { events } = toEvents(otlp, { customers: { "claude key": "acme-corp" } });
  assert.equal(events[0].customer_reference, "acme-corp");
});

test("cost: split prompt/completion, proportional, adds up exactly", async () => {
  const { allocateCost } = await import("../src/cost.js");
  const types = { Input: 3000, "Cached Input": 8000, "Cache Write": 600, "Cache Write 1h": 400, Output: 1250, Reasoning: 600 };
  const c = allocateCost(types, { total: 0.0451, prompt: 0.0151, completion: 0.03 });
  const sum = (keys) => keys.reduce((s, k) => s + Math.round(Number(c[k]) * 1e12), 0);
  assert.equal(sum(Object.keys(c)), 0.0451 * 1e12);
  assert.equal(sum(["Output", "Reasoning"]), 0.03 * 1e12);
  assert.equal(c.Output, "0.02027027027"); // 1250/1850 of 0.03
  assert.equal(allocateCost(types, {}), null); // no cost reported: value omitted
  // no split: total over all events; zero cost stays an explicit 0
  assert.deepEqual(allocateCost({ Input: 16, Output: 9, Reasoning: 89 }, { total: 0 }), { Input: "0", Output: "0", Reasoning: "0" });
  // completion cost but no completion tokens: lands on the biggest event
  assert.deepEqual(allocateCost({ Input: 10 }, { total: 0.5, prompt: 0.2, completion: 0.3 }), { Input: "0.5" });
});

test("cost from a real trace goes on each event as an amount", () => {
  const otlp = JSON.parse(readFileSync(new URL("sample-broadcast-real.json", import.meta.url), "utf8"));
  const root = otlp.resourceSpans[0].scopeSpans[0].spans.find((s) => !s.parentSpanId);
  const set = (k, v) => { const a = root.attributes.find((x) => x.key === k); a.value = { doubleValue: v }; };
  set("gen_ai.usage.total_cost", 0.00114); set("gen_ai.usage.input_cost", 0.00002); set("gen_ai.usage.output_cost", 0.00112);
  const { events } = toEvents(otlp);
  const cost = Object.fromEntries(events.map((e) => [e.meter_properties[3].value, e.meter_values[1]]));
  assert.deepEqual(cost.Input, { reference: "llm_cost", amount: { quantity: "0.00002", currency: "USD" } });
  assert.equal(Number(cost.Output.amount.quantity) + Number(cost.Reasoning.amount.quantity), 0.00112);
});

test("relay and SDK share one cost module", () => {
  assert.equal(readFileSync(new URL("../src/cost.js", import.meta.url), "utf8"),
    readFileSync(new URL("../sdk/src/cost.js", import.meta.url), "utf8"));
});
