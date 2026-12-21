// 0.13.0: refused events wait and are sent again, a model new on the rate cards is renamed from the meter's own list,
// and stream_options is only added where the endpoint takes it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SolvimonUsage, withSolvimon, fileStore, memoryStore } from "../src/index.js";
import { fakeSolvimon } from "./fake-solvimon.js";

const noSleep = async () => {};
const make = (fetch, o = {}) => {
  const errors = [];
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onError: (e) => errors.push(e),
    onMeterChange: () => {}, ...o });
  return { u, errors };
};
const call = (customer = "acme", reference = "r1") =>
  ({ meter: "api_calls", customer, reference, values: { calls: 1 } });
const addApiCalls = (fetch) => {
  fetch.vals.set("calls", { id: "v_calls", reference: "calls", type: "NUMBER" });
  fetch.meters.set("api_calls", { id: "m_api", reference: "api_calls", meter_properties: [], meter_values: [{ id: "v_calls" }] });
};

// The managed meter, with an llm_model list.
function managed(fetch, models) {
  const ids = [];
  for (const ref of ["llm_provider", "llm_service_tier", "llm_token_type", "llm_prompt_tokens"]) ids.push(fetch.addProp({ id: `p_${ref}`, reference: ref, type: "STRING" }).id);
  const model = fetch.addProp({ id: "p_llm_model", reference: "llm_model", type: "ENUM", enum_values: models });
  ids.push(model.id);
  fetch.vals.set("llm_tokens", { id: "v_tokens", reference: "llm_tokens", type: "NUMBER" });
  fetch.meters.set("llm_token_usage", { id: "m_managed", reference: "llm_token_usage",
    meter_properties: ids.map((id) => ({ id })), meter_values: [{ id: "v_tokens" }] });
  return model;
}

test("a refused event waits in memory and is billed once the cause is fixed", async () => {
  const fetch = fakeSolvimon();
  const { u, errors } = make(fetch);
  u.trackEvent(call());
  await u.flush();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].rejected, true);
  assert.match(errors[0].message, /wait in the rejected store/);
  assert.equal((await u.rejected()).length, 1);

  assert.equal(await u.resendRejected(), 0); // still refused: kept, and onError is not told again
  assert.equal(errors.length, 1);
  assert.equal((await u.rejected()).length, 1);

  addApiCalls(fetch); // the meter is created
  assert.equal(await u.resendRejected(), 1);
  assert.deepEqual(fetch.stored.map((e) => e.reference), ["r1"]);
  assert.deepEqual(await u.rejected(), []);
  await u.shutdown();
});

test("rejectedStore: false drops refused events, as before", async () => {
  const fetch = fakeSolvimon();
  const { u, errors } = make(fetch, { rejectedStore: false });
  u.trackEvent(call());
  await u.flush();
  assert.equal(errors[0].rejected, false);
  assert.equal(errors[0].events.length, 1);
  assert.deepEqual(await u.rejected(), []);
  assert.equal(await u.resendRejected(), 0);
});

test("with a fileStore, refused events wait in its rejected folder and survive a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "solvimon-rejected-"));
  try {
    const fetch = fakeSolvimon();
    const first = make(fetch, { store: fileStore(dir), retryRejectedMs: 0 });
    first.u.trackEvent(call());
    await first.u.flush();
    await first.u.shutdown();
    assert.equal((await readdir(join(dir, "rejected"))).filter((n) => n.endsWith(".json")).length, 1);
    assert.equal((await readdir(dir)).filter((n) => n.endsWith(".json")).length, 0); // not in the outage store

    addApiCalls(fetch);
    const second = make(fetch, { store: fileStore(dir), retryRejectedMs: 0 });
    assert.equal(await second.u.resendRejected(), 1);
    assert.deepEqual(fetch.stored.map((e) => e.reference), ["r1"]);
    assert.equal((await readdir(join(dir, "rejected"))).filter((n) => n.endsWith(".json")).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("clearRejected forgets what waits; the memory store drops its oldest batch when full", async () => {
  const fetch = fakeSolvimon();
  const { u } = make(fetch);
  u.trackEvent(call("a", "r1"));
  u.trackEvent(call("b", "r2"));
  await u.flush();
  assert.equal(await u.clearRejected(), 2);
  assert.deepEqual(await u.rejected(), []);

  const evicted = [];
  const s = memoryStore(3, (events) => evicted.push(...events));
  s.save([1, 2]);
  s.save([3, 4]);
  assert.deepEqual(evicted, [1, 2]);
  assert.deepEqual(s.list().map((b) => b.events), [[3, 4]]);
});

test("a dated model new on the rate cards is renamed from the meter's list and billed", async () => {
  const fetch = fakeSolvimon();
  managed(fetch, ["claude-zeta-9"]);
  const { u, errors } = make(fetch);
  u.track({ id: "msg_1", model: "claude-zeta-9-20270101", usage: { input_tokens: 10, output_tokens: 5 } }, { api: "anthropic", customer: "acme" });
  await u.flush();
  assert.deepEqual(errors.filter((e) => e.events), []);
  assert.deepEqual([...new Set(fetch.stored.map((e) => e.meter_properties.find((p) => p.reference === "llm_model").value))], ["claude-zeta-9"]);
  assert.equal(fetch.calls.filter((c) => c.method === "GET" && c.path === "meter-properties/llm_model").length, 1);
  assert.equal(fetch.calls.filter((c) => c.method !== "GET" && c.path !== "events/ingest-list").length, 0); // read only

  // Learned: the next response is named right away.
  u.track({ id: "msg_2", model: "claude-zeta-9-20270101", usage: { input_tokens: 1, output_tokens: 1 } }, { api: "anthropic", customer: "acme" });
  await u.flush();
  assert.equal(fetch.calls.filter((c) => c.path === "events/ingest-list").length, 3);
});

test("a model not on the meter yet waits, and is billed after Solvimon adds it", async () => {
  const fetch = fakeSolvimon();
  const model = managed(fetch, ["claude-zeta-9"]);
  const { u, errors } = make(fetch);
  u.track({ id: "msg_3", model: "claude-omega-1", usage: { input_tokens: 10, output_tokens: 5 } }, { api: "anthropic", customer: "acme" });
  await u.flush();
  assert.equal(errors.filter((e) => e.rejected).length, 1);
  assert.equal(fetch.stored.length, 0);
  model.enum_values.push("claude-omega-1");
  assert.equal(await u.resendRejected(), 2);
  assert.equal(fetch.stored.length, 2);
  await u.shutdown();
});

// An OpenAI-style client on a given base URL: a stream ends with usage only when stream_options asks for it.
function client(baseURL) {
  return {
    baseURL,
    chat: { completions: { seen: [], async create(params) {
      this.seen.push(params);
      const usage = params.stream_options?.include_usage ? { prompt_tokens: 3, completion_tokens: 2 } : null;
      return (async function* () {
        yield { id: "c1", model: "gpt-5.4", choices: [{ delta: { content: "hi" } }], usage: null };
        if (usage) yield { id: "c1", model: "gpt-5.4", choices: [], usage };
      })();
    } } },
  };
}
async function stream(baseURL, o = {}) {
  const fetch = fakeSolvimon();
  const errors = [];
  const raw = client(baseURL);
  const c = withSolvimon(raw, { apiKey: "k", environment: "test", fetch, provider: "openai", customer: "acme", onError: (e) => errors.push(e), ...o });
  for await (const _ of await c.chat.completions.create({ model: "gpt-5.4", messages: [], stream: true, ...o.params })) { /* read */ }
  return { sent: raw.chat.completions.seen[0], errors };
}

test("stream_options is added only for endpoints known to take it", async () => {
  for (const url of ["https://api.openai.com/v1", "https://x.openai.azure.com/openai", "https://openrouter.ai/api/v1",
    "https://dbc-1.cloud.databricks.com/serving-endpoints", "https://gateway.ai.cloudflare.com/v1/a/g/openai"]) {
    assert.deepEqual((await stream(url)).sent.stream_options, { include_usage: true }, url);
  }
  const mistral = await stream("https://api.mistral.ai/v1");
  assert.equal(mistral.sent.stream_options, undefined);
  assert.match(mistral.errors[0].message, /ended without usage.*streamUsage: true/);

  assert.deepEqual((await stream("https://api.mistral.ai/v1", { streamUsage: true })).sent.stream_options, { include_usage: true });
  assert.equal((await stream("https://api.openai.com/v1", { streamUsage: false })).sent.stream_options, undefined);
  const own = await stream("https://api.openai.com/v1", { params: { stream_options: { include_usage: false } } });
  assert.deepEqual(own.sent.stream_options, { include_usage: false }); // the caller's own choice stays
});
