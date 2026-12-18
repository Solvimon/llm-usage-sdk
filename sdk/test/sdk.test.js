import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SolvimonUsage, withSolvimon, responseToEvents } from "../src/index.js";
import { toEvents } from "../../src/map.js";

const byType = (events) => Object.fromEntries(events.map((e) => [e.meter_properties[3].value, Number(e.meter_values[0].number)]));

// The real response behind the real Broadcast trace in ../../test/sample-broadcast-real.json.
const REAL = {
  id: "gen-1797602928-UQFSBOeUVwbL8qQgl6Gi", model: "z-ai/glm-5.3:free", created: 1797602928,
  usage: {
    prompt_tokens: 16, completion_tokens: 98, total_tokens: 114, cost: 0,
    prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 89 },
  },
};

test("maps a real OpenRouter response like the relay does", () => {
  const { events, warning } = responseToEvents(REAL, { customer: "openrouter-relay-test" });
  assert.equal(warning, undefined);
  assert.deepEqual(byType(events), { Input: 16, Output: 9, Reasoning: 89 });
  assert.deepEqual(events[0].meter_properties.slice(0, 3).map((p) => p.value), ["zai", "glm-5.3", "Standard"]);
  assert.equal(events[0].timestamp, "2026-12-18T14:08:48Z");
});

test("SDK and relay build the same references for the same generation, so nothing is counted twice", () => {
  const otlp = JSON.parse(readFileSync(new URL("../../test/sample-broadcast-real.json", import.meta.url), "utf8"));
  const relay = toEvents(otlp).events.map((e) => e.reference).sort();
  const sdk = responseToEvents(REAL, { customer: "openrouter-relay-test" }).events.map((e) => e.reference).sort();
  assert.deepEqual(sdk, relay);
});

test("cache reads, cache writes, reasoning and tier", () => {
  const { events } = responseToEvents({
    id: "gen-1", model: "anthropic/claude-opus-5.5", service_tier: "priority",
    usage: {
      prompt_tokens: 12000, completion_tokens: 1850,
      prompt_tokens_details: { cached_tokens: 8000, cache_write_tokens: 1000, cache_write_1h_tokens: 400 },
      completion_tokens_details: { reasoning_tokens: 600 },
    },
  }, { customer: "acme" });
  assert.deepEqual(byType(events), { Input: 3000, "Cached Input": 8000, "Cache Write": 600, "Cache Write 1h": 400, Output: 1250, Reasoning: 600 });
  assert.equal(events[0].meter_properties[1].value, "claude-opus-5-5");
  assert.equal(events[0].meter_properties[2].value, "Priority");
  assert.equal(events[0].meter_properties[4].value, "12000");
});

test("no customer or unknown provider: nothing sent, a warning instead", () => {
  assert.match(responseToEvents(REAL, {}).warning, /no customer/);
  assert.match(responseToEvents({ ...REAL, model: "nvidia/nemotron:free" }, { customer: "c" }).warning, /not on the managed rate cards/);
});

function fakeFetch(statuses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), key: init.headers["X-API-KEY"] });
    const status = statuses.shift() ?? 200;
    if (status === "throw") throw new Error("socket hang up");
    return new Response("{}", { status });
  };
  return Object.assign(fn, { calls });
}

test("sender batches, retries 5xx and network errors, drops 4xx", async () => {
  const errors = [];
  const fetch = fakeFetch([503, "throw", 200]);
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, onError: (e) => errors.push(e), maxRetries: 3 });
  u.track(REAL, { customer: "c" });
  u.track({ ...REAL, id: "gen-2" }, { customer: "c" });
  await u.flush();
  assert.equal(fetch.calls.length, 3);
  assert.equal(fetch.calls[2].url, "https://test.api.solvimon.com/v1/events/ingest-list");
  assert.equal(fetch.calls[2].body.meter_datas.length, 6);
  assert.equal(fetch.calls[2].key, "k");
  assert.equal(errors.length, 0);

  const bad = fakeFetch([400]);
  const u2 = new SolvimonUsage({ apiKey: "k", environment: "live", fetch: bad, onError: (e) => errors.push(e) });
  u2.track(REAL, { customer: "c" });
  await u2.flush();
  assert.equal(bad.calls.length, 1);
  assert.equal(bad.calls[0].url, "https://api.solvimon.com/v1/events/ingest-list");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].events.length, 3);
});

test("environment is required so a key never goes to the wrong host", () => {
  assert.throws(() => new SolvimonUsage({ apiKey: "k" }), /environment/);
});

function fakeClient() {
  return {
    other: 42,
    chat: {
      completions: {
        seen: [],
        async create(params) {
          this.seen.push(params);
          if (!params.stream) return REAL;
          return (async function* () {
            yield { id: REAL.id, model: REAL.model, choices: [{ delta: { content: "hi" } }], usage: null };
            yield { id: REAL.id, model: REAL.model, created: REAL.created, choices: [], usage: REAL.usage };
          })();
        },
      },
    },
  };
}

test("withSolvimon: normal call, customer from params.user, other client members untouched", async () => {
  const fetch = fakeFetch([]);
  const raw = fakeClient();
  const client = withSolvimon(raw, { apiKey: "k", environment: "test", fetch });
  const res = await client.chat.completions.create({ model: REAL.model, messages: [], user: "acct-1" });
  assert.equal(res, REAL);
  assert.equal(client.other, 42);
  await client.solvimon.flush();
  assert.equal(fetch.calls[0].body.meter_datas[0].customer_reference, "acct-1");
});

test("withSolvimon: streamed call asks for usage and tracks it when the stream ends", async () => {
  const fetch = fakeFetch([]);
  const raw = fakeClient();
  const client = withSolvimon(raw, { apiKey: "k", environment: "test", fetch, customer: () => "acct-2" });
  const stream = await client.chat.completions.create({ model: REAL.model, messages: [], stream: true });
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  assert.equal(chunks.length, 2);
  assert.deepEqual(raw.chat.completions.seen[0].stream_options, { include_usage: true });
  await client.solvimon.flush();
  assert.deepEqual(byType(fetch.calls[0].body.meter_datas), { Input: 16, Output: 9, Reasoning: 89 });
  assert.equal(fetch.calls[0].body.meter_datas[0].customer_reference, "acct-2");
});

test("tracking problems never break the caller's request", async () => {
  const errors = [];
  const client = withSolvimon(fakeClient(), { apiKey: "k", environment: "test", fetch: fakeFetch([]), onError: (e) => errors.push(e) });
  const res = await client.chat.completions.create({ model: REAL.model, messages: [] }); // no user, no default
  assert.equal(res, REAL);
  assert.match(errors[0].message, /no customer/);
});

test("usage.cost becomes an llm_cost amount, spread over the events", () => {
  const { events } = responseToEvents({ ...REAL, usage: { ...REAL.usage, cost: 0.000114 } }, { customer: "c" });
  const q = events.map((e) => e.meter_values[1]);
  assert.ok(q.every((v) => v.reference === "llm_cost" && v.amount.currency === "USD"));
  assert.equal(q.reduce((s, v) => s + Math.round(Number(v.amount.quantity) * 1e12), 0), 114000000);
  const none = responseToEvents({ ...REAL, usage: { ...REAL.usage, cost: undefined } }, { customer: "c" });
  assert.equal(none.events[0].meter_values.length, 1); // no cost reported: value omitted
});

test("SDK and relay put the same cost on the same events", () => {
  const otlp = JSON.parse(readFileSync(new URL("../../test/sample-broadcast-real.json", import.meta.url), "utf8"));
  const root = otlp.resourceSpans[0].scopeSpans[0].spans.find((s) => !s.parentSpanId);
  root.attributes.find((x) => x.key === "gen_ai.usage.total_cost").value = { doubleValue: 0.000114 };
  const relay = toEvents(otlp).events.map((e) => [e.reference, e.meter_values[1].amount.quantity]).sort();
  // Broadcast's input_cost/output_cost are 0 in this trace, which does not add up to 0.000114, so both spread the total.
  const sdk = responseToEvents({ ...REAL, usage: { ...REAL.usage, cost: 0.000114 } }, { customer: "c" })
    .events.map((e) => [e.reference, e.meter_values[1].amount.quantity]).sort();
  assert.deepEqual(sdk, relay);
});

test("BYOK: cost is OpenRouter's fee plus the provider's upstream bill", async () => {
  const { generationCost } = await import("../src/mapping.js");
  const byok = { cost: 0.0005, is_byok: true,
    cost_details: { upstream_inference_cost: 0.01, upstream_inference_prompt_cost: 0.004, upstream_inference_completions_cost: 0.006 } };
  const c = generationCost(byok);
  assert.ok(Math.abs(c.total - 0.0105) < 1e-12);
  assert.ok(Math.abs(c.prompt - 0.0042) < 1e-12); // 40% of the total, like the upstream split
  assert.ok(Math.abs(c.prompt + c.completion - c.total) < 1e-12);
  // Not BYOK: upstream_inference_cost is already inside usage.cost, so it is not added.
  assert.equal(generationCost({ ...byok, is_byok: false }).total, 0.0005);
  // BYOK without an upstream figure: only the fee is known.
  assert.equal(generationCost({ cost: 0.0005, is_byok: true }).total, 0.0005);
  assert.deepEqual(generationCost({}), {});

  const { events } = responseToEvents({ ...REAL, usage: { ...REAL.usage, ...byok } }, { customer: "c" });
  const sum = events.reduce((s, e) => s + Math.round(Number(e.meter_values[1].amount.quantity) * 1e12), 0);
  assert.equal(sum, 10500000000); // 0.0105 USD, exactly
});
