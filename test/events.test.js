// trackEvent: usage events for any meter, through the same queue, batches and meter setup as track().
import { test } from "node:test";
import assert from "node:assert/strict";
import { SolvimonUsage, toEvent, withCustomer } from "../src/index.js";
import { fakeSolvimon } from "./fake-solvimon.js";

const noSleep = async () => {};
const REAL = {
  id: "gen-1", model: "z-ai/glm-5.3:free", created: 1797602928,
  usage: { prompt_tokens: 16, completion_tokens: 98, cost: 0.002, completion_tokens_details: { reasoning_tokens: 89 } },
};
const changes = (fetch) => fetch.calls.filter((c) => c.method !== "GET" && c.path !== "events/ingest-list").map((c) => `${c.method} ${c.path}`);
const make = (fetch, o = {}) => {
  const errors = [];
  const notices = [];
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onError: (e) => errors.push(e),
    onMeterChange: (m) => notices.push(m), ...o });
  return { u, errors, notices };
};

// A platform meter api_calls with an ENUM property region (eu only) and a NUMBER value calls.
function withApiCalls(fetch) {
  const region = fetch.addProp({ id: "p_region", reference: "region", type: "ENUM", enum_values: ["eu"], status: "ACTIVE" });
  fetch.vals.set("calls", { id: "v_calls", reference: "calls", type: "NUMBER", status: "ACTIVE" });
  fetch.meters.set("api_calls", { id: "m_api", reference: "api_calls",
    meter_properties: [{ id: region.id, required: false }], meter_values: [{ id: "v_calls", required: false }] });
}

test("toEvent: properties as strings, numbers and amounts, timestamps without milliseconds", () => {
  const e = toEvent({ meter: "api_calls", customer: "acme", reference: "req-1", timestamp: 1797602928,
    properties: { endpoint: "/v1/search", cached: true, skip: undefined, retries: 0 },
    values: { calls: 1, bytes: "2048", fee: { amount: 0.25, currency: "EUR" } } });
  assert.deepEqual(e, {
    meter_reference: "api_calls", customer_reference: "acme", reference: "req-1", timestamp: "2026-12-18T14:08:48Z",
    meter_properties: [{ reference: "endpoint", value: "/v1/search" }, { reference: "cached", value: "true" }, { reference: "retries", value: "0" }],
    meter_values: [{ reference: "calls", number: "1" }, { reference: "bytes", number: "2048" },
      { reference: "fee", amount: { quantity: "0.25", currency: "EUR" } }],
  });
  assert.equal(toEvent({ meter: "m", customer: "c", values: { n: 1 }, timestamp: new Date("2026-12-21T10:00:00.123Z") }).timestamp, "2026-12-21T10:00:00Z");
  assert.equal(toEvent({ meter: "m", customer: "c", values: { n: 1 }, timestamp: 1797602928000 }).timestamp, "2026-12-18T14:08:48Z");
  const a = toEvent({ meter: "m", customer: "c", values: { n: 1 } });
  const b = toEvent({ meter: "m", customer: "c", values: { n: 1 } });
  assert.notEqual(a.reference, b.reference); // generated per call
});

test("a bad event goes to onError and is not queued; trackEvent never throws", () => {
  const { u, errors } = make(fakeSolvimon());
  assert.equal(u.trackEvent({ values: { n: 1 }, customer: "acme" }), 0);
  assert.equal(u.trackEvent({ meter: "llm_token_usage", customer: "acme", values: { n: 1 } }), 0);
  assert.equal(u.trackEvent({ meter: "api_calls", values: { calls: 1 } }), 0);
  assert.equal(u.trackEvent({ meter: "api_calls", customer: "acme" }), 0);
  assert.equal(u.trackEvent({ meter: "api_calls", customer: "acme", values: { calls: "many" } }), 0);
  assert.equal(u.trackEvent({ meter: "api_calls", customer: "acme", values: { fee: { amount: 1 } } }), 0);
  assert.equal(u.trackEvent({ meter: "api_calls", customer: "acme", values: { calls: 1 }, timestamp: "yesterday" }), 0);
  assert.equal(u.trackEvent(), 0);
  assert.deepEqual(errors.map((e) => e.message.split(":")[0]), [
    "trackEvent", "trackEvent", "trackEvent api_calls", "trackEvent api_calls", "trackEvent api_calls", "trackEvent api_calls",
    "trackEvent", "trackEvent"]);
  assert.match(errors[1].message, /managed LLM meter: use track\(\)/);
  assert.equal(u.queue.length, 0);
});

test("events for an existing meter are sent in the same batches as track(); the customer comes from withCustomer", async () => {
  const fetch = fakeSolvimon();
  withApiCalls(fetch);
  const { u, errors } = make(fetch, { meter: "ai_usage" });
  withCustomer("acme", () => {
    u.track(REAL);
    assert.equal(u.trackEvent({ meter: "api_calls", properties: { region: "eu" }, values: { calls: 3 } }), 1);
  });
  await u.flush();
  assert.deepEqual(errors, []);
  assert.deepEqual(fetch.stored.map((e) => `${e.meter_reference}:${e.customer_reference}`),
    ["ai_usage:acme", "ai_usage:acme", "ai_usage:acme", "api_calls:acme"]);
  assert.equal(fetch.calls.filter((c) => c.path === "events/ingest-list").at(-1).body.meter_datas.length, 4);
});

test("by default the SDK changes no trackEvent meter: only that meter's events are dropped", async () => {
  const fetch = fakeSolvimon();
  withApiCalls(fetch);
  // The LLM meter ai_usage is set up as usual; storage (missing) and a new region on api_calls are refused.
  const { u, errors } = make(fetch, { meter: "ai_usage" });
  u.track(REAL, { customer: "acme" });
  u.trackEvent({ meter: "storage", customer: "acme", values: { gb: 2 } });
  u.trackEvent({ meter: "api_calls", customer: "acme", properties: { region: "us" }, values: { calls: 1 } });
  u.trackEvent({ meter: "api_calls", customer: "acme", properties: { region: "eu" }, values: { calls: 1 } });
  await u.flush();
  assert.deepEqual(fetch.stored.map((e) => e.meter_reference), ["ai_usage", "ai_usage", "ai_usage", "api_calls"]);
  assert.deepEqual(errors.map((e) => e.events.map((x) => x.meter_reference)), [["storage"], ["api_calls"]]);
  assert.ok(!fetch.meters.has("storage"));
  assert.deepEqual(fetch.props.get("region").enum_values, ["eu"]);
  assert.ok(changes(fetch).every((c) => !/storage|region|api_calls/.test(c)), changes(fetch).join(", "));
});

test("eventMeters.setup creates a missing meter with STRING properties and NUMBER / AMOUNT values", async () => {
  const fetch = fakeSolvimon();
  const { u, errors, notices } = make(fetch, { eventMeters: { setup: true } });
  u.trackEvent({ meter: "storage", customer: "acme", properties: { bucket: "logs" }, values: { gb: 2, fee: { amount: "0.40", currency: "EUR" } } });
  await u.flush();
  assert.deepEqual(errors, []);
  assert.equal(fetch.stored.length, 1);
  const m = fetch.meters.get("storage");
  assert.equal(m.meter_properties.length, 1);
  assert.equal(m.meter_values.length, 2);
  assert.deepEqual([fetch.props.get("bucket").type, fetch.vals.get("gb").type, fetch.vals.get("fee").type], ["STRING", "NUMBER", "AMOUNT"]);
  assert.ok(notices.some((x) => /created meter storage/.test(x)));
});

test("eventMeters.setup adds a property the meter lacks; autoEnum extends an ENUM list", async () => {
  const fetch = fakeSolvimon();
  withApiCalls(fetch);
  const { u, errors } = make(fetch, { eventMeters: { setup: true, autoEnum: true } });
  u.trackEvent({ meter: "api_calls", customer: "acme", properties: { region: "us", endpoint: "/v1/search" }, values: { calls: 1 } });
  u.trackEvent({ meter: "api_calls", customer: "acme", properties: { region: "ap" }, values: { calls: 1 } });
  await u.flush();
  assert.deepEqual(errors, []);
  assert.equal(fetch.stored.length, 2);
  assert.deepEqual(fetch.props.get("region").enum_values, ["eu", "us", "ap"]); // one update for both
  assert.equal(fetch.meters.get("api_calls").meter_properties.length, 2);
  assert.equal(fetch.props.get("endpoint").type, "STRING");
});

test("autoEnum alone extends lists but creates nothing", async () => {
  const fetch = fakeSolvimon();
  withApiCalls(fetch);
  const { u, errors } = make(fetch, { eventMeters: { autoEnum: true } });
  u.trackEvent({ meter: "api_calls", customer: "acme", properties: { region: "us" }, values: { calls: 1 } });
  u.trackEvent({ meter: "storage", customer: "acme", values: { gb: 1 } });
  await u.flush();
  assert.deepEqual(fetch.stored.map((e) => e.meter_reference), ["api_calls"]);
  assert.deepEqual(errors.map((e) => e.events[0].meter_reference), ["storage"]);
  assert.ok(!fetch.meters.has("storage"));
});
