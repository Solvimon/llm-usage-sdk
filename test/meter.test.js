// Managed vs custom meters, against a fake Solvimon with meters, properties and values. Its errors are the real
// API's (test API, 2026-12-19).
import { test } from "node:test";
import assert from "node:assert/strict";
import { SolvimonUsage, resolveMeter, responseToEvents, toMeter, MANAGED } from "../src/index.js";

const REAL = {
  id: "gen-1", model: "z-ai/glm-5.3:free", created: 1797602928,
  usage: { prompt_tokens: 16, completion_tokens: 98, cost: 0.002, completion_tokens_details: { reasoning_tokens: 89 } },
};
const noSleep = async () => {};

function fakeSolvimon({ lag = 0 } = {}) {
  let n = 0;
  const id = (p) => `${p}_${++n}`;
  const props = new Map(); // reference -> {id, reference, type, enum_values, pending: Map(value -> refusals left)}
  const vals = new Map();
  const meters = new Map(); // reference -> {id, reference, meter_properties: [{id, required}], meter_values}
  const calls = [];
  const stored = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const byId = (map, i) => [...map.values()].find((x) => x.id === i);
  const addProp = (p) => { props.set(p.reference, { lagLeft: 0, ...p }); return props.get(p.reference); };

  const fn = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = url.split("/v1/")[1];
    calls.push({ method, path, body });
    const [kind, ref] = path.split("/").map(decodeURIComponent);
    if (kind === "events") {
      for (const [i, e] of body.meter_datas.entries()) {
        const m = meters.get(e.meter_reference);
        if (!m) return json(404, { type: "INVALID_REQUEST", code: "RESOURCE_NOT_FOUND", message: "The requested resource was not found", resource_id: e.meter_reference, resource_type: "METER" });
        for (const [j, p] of e.meter_properties.entries()) {
          const prop = props.get(p.reference);
          if (!prop || !m.meter_properties.some((x) => x.id === prop.id)) {
            return json(400, { type: "INVALID_REQUEST", code: "INVALID_FIELD", field: `meter_datas.${i}..meter_properties.${j}.reference`,
              message: prop ? `Meter Property ${p.reference} not associated with the given meter` : `Meter Property ${p.reference} not found` });
          }
          // A list change reaches ingest a while later: refused lagLeft more times.
          if (prop.type === "ENUM" && (!prop.enum_values.includes(p.value) || prop.lagLeft > 0)) {
            if (prop.lagLeft > 0) prop.lagLeft--;
            return json(400, { type: "INVALID_REQUEST", code: "INVALID_FIELD", field: `meter_datas.${i}..meter_properties.${j}.value`,
              message: `provided value (${p.value}) is not in the list of possible ENUMs defined in the meter property. Choose from the following ENUMs: ${prop.enum_values.join(", ")}` });
          }
        }
        for (const [j, v] of e.meter_values.entries()) {
          const val = vals.get(v.reference);
          if (!val || !m.meter_values.some((x) => x.id === val.id)) {
            return json(400, { type: "INVALID_REQUEST", code: "INVALID_FIELD", field: `meter_datas.${i}..meter_values.${j}`,
              message: val ? `Meter Value ${v.reference} not associated with the given meter` : `Meter Value ${v.reference} not found` });
          }
        }
      }
      stored.push(...body.meter_datas);
      return json(201, { meter_datas: body.meter_datas });
    }
    const store = kind === "meters" ? meters : kind === "meter-properties" ? props : vals;
    if (method === "GET") return store.has(ref) ? json(200, store.get(ref)) : json(404, { code: "RESOURCE_NOT_FOUND" });
    if (method === "POST") {
      if (store.has(body.reference)) return json(400, { type: "INVALID_REQUEST", code: "INVALID_FIELD", field: "reference", message: "reference already in use" });
      if (body.type === "ENUM" && !body.enum_values?.length) return json(400, { field: "enum_values", message: "empty collection provided, but a value is required" });
      const made = { id: id(kind), ...body };
      if (kind === "meter-properties") addProp(made); else store.set(body.reference, made);
      return json(201, made);
    }
    if (method === "PATCH") {
      const it = store.get(ref);
      if (kind === "meter-properties") {
        if (body.enum_values && !body.type) return json(400, { field: "enum_values", message: "field can only be set in conjunction with 'type'" });
        if (it.enum_values.some((v) => !body.enum_values.includes(v))) return json(400, { message: "Can not remove elements within field" });
        it.lagLeft = lag;
        it.enum_values = body.enum_values;
      } else Object.assign(it, body);
      return json(200, it);
    }
    return json(405, {});
  };
  return Object.assign(fn, { calls, stored, props, vals, meters, byId, addProp });
}

const changes = (fetch) => fetch.calls.filter((c) => c.method !== "GET" && c.path !== "events/ingest-list").map((c) => `${c.method} ${c.path}`);

test("the managed meter is the default, unchanged, and can't be named as a custom one", () => {
  assert.equal(resolveMeter(), MANAGED);
  assert.equal(resolveMeter("managed"), MANAGED);
  assert.throws(() => resolveMeter({ reference: "llm_token_usage" }), /managed meter/);
  assert.throws(() => resolveMeter("llm_token_usage"), /managed meter/);
  assert.throws(() => resolveMeter({ reference: "x", properties: { colour: "c" } }), /unknown field colour/);
  assert.throws(() => resolveMeter({ reference: "x", values: { tokens: false } }), /can't be left out/);
  const { events } = responseToEvents(REAL, { customer: "acme" });
  assert.equal(toMeter(events, MANAGED, { app: "web" }), events);
});

test("a custom meter gets the platform's references, leaves fields out and adds its own properties", () => {
  const meter = resolveMeter({ reference: "ai_usage", properties: { model: "ai_model", promptTokens: false }, values: { cost: false } });
  const [e] = toMeter(responseToEvents(REAL, { customer: "acme" }).events, meter, { app: "web", team: 7, skip: undefined });
  assert.equal(e.meter_reference, "ai_usage");
  assert.deepEqual(e.meter_properties.map((p) => [p.reference, p.value]),
    [["provider", "zai"], ["ai_model", "glm-5.3"], ["service_tier", "Standard"], ["token_type", "Input"], ["app", "web"], ["team", "7"]]);
  assert.deepEqual(e.meter_values.map((v) => v.reference), ["tokens"]);
});

test("extraProperties as a function, and properties per track() call", async () => {
  const fetch = fakeSolvimon();
  const seen = [];
  const u = new SolvimonUsage({
    apiKey: "k", environment: "test", fetch, sleep: noSleep, onMeterChange: () => {},
    meter: { reference: "ai_usage", extraProperties: (info) => { seen.push(info); return { region: "eu" }; } },
  });
  u.track(REAL, { customer: "acme", properties: { feature: "chat" } });
  await u.flush();
  assert.equal(seen[0].customer, "acme");
  assert.equal(seen[0].model, "glm-5.3");
  assert.deepEqual(fetch.stored[0].meter_properties.slice(-2), [{ reference: "region", value: "eu" }, { reference: "feature", value: "chat" }]);
});

test("setup creates a missing meter with its properties and values, then sends", async () => {
  const fetch = fakeSolvimon();
  const notices = [];
  const errors = [];
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onMeterChange: (m) => notices.push(m),
    onError: (e) => errors.push(e), meter: { reference: "ai_usage", extraProperties: { app: "web" } } });
  u.track(REAL, { customer: "acme" });
  await u.flush();
  assert.deepEqual(errors, []);
  assert.equal(fetch.stored.length, 3);
  const m = fetch.meters.get("ai_usage");
  assert.equal(m.status, "ACTIVE");
  assert.equal(m.meter_properties.length, 6);
  assert.ok(m.meter_properties.every((x) => x.required === false));
  const type = (r) => fetch.props.get(r)?.type ?? fetch.vals.get(r)?.type;
  assert.deepEqual(["provider", "model", "service_tier", "token_type", "prompt_tokens", "app", "tokens", "cost"].map(type),
    ["ENUM", "ENUM", "ENUM", "ENUM", "NUMBER", "STRING", "NUMBER", "AMOUNT"]);
  assert.deepEqual(fetch.props.get("token_type").enum_values, ["Input", "Output", "Reasoning"]); // seeded with what it sent
  assert.ok(notices.some((x) => /created meter ai_usage/.test(x)));
});

test("setup adds a property the meter is missing, keeping the fields it has", async () => {
  const fetch = fakeSolvimon();
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onMeterChange: () => {},
    meter: { reference: "ai_usage", properties: { provider: false, serviceTier: false, tokenType: false, promptTokens: false }, values: { cost: false } } });
  u.track(REAL, { customer: "acme" });
  await u.flush();
  const before = fetch.meters.get("ai_usage").meter_properties;
  assert.equal(before.length, 1);

  // The platform now wants the token type too.
  const v2 = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onMeterChange: () => {},
    meter: { reference: "ai_usage", properties: { provider: false, serviceTier: false, promptTokens: false }, values: { cost: false } } });
  v2.track({ ...REAL, id: "gen-2" }, { customer: "acme" });
  await v2.flush();
  assert.equal(fetch.stored.length, 6);
  const after = fetch.meters.get("ai_usage").meter_properties;
  assert.deepEqual(after.slice(0, 1), before);
  assert.equal(after[1].id, fetch.props.get("token_type").id);
  assert.equal(after[1].required, false);
});

test("autoEnum adds every new value in one update and waits until ingest accepts it", async () => {
  const fetch = fakeSolvimon({ lag: 2 }); // refused twice more after it was added, like the real API's ~1 s
  fetch.addProp({ id: "p_model", reference: "model", type: "ENUM", enum_values: ["glm-5.3"] });
  const slept = [];
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: async (ms) => slept.push(ms), onMeterChange: () => {},
    meter: { reference: "ai_usage" } });
  u.track(REAL, { customer: "acme" }); // creates the meter
  await u.flush();
  u.track({ ...REAL, id: "gen-2", model: "openai/gpt-7-preview" }, { customer: "acme" });
  u.track({ ...REAL, id: "gen-3", model: "openai/gpt-7-mini" }, { customer: "acme" });
  await u.flush();
  assert.deepEqual(fetch.props.get("model").enum_values, ["glm-5.3", "gpt-7-preview", "gpt-7-mini"]);
  const patches = fetch.calls.filter((c) => c.method === "PATCH" && c.path === "meter-properties/model");
  assert.equal(patches.length, 1);
  assert.equal(patches[0].body.type, "ENUM");
  assert.equal(fetch.stored.length, 9);
  assert.deepEqual(slept.slice(-3), [1000, 1000, 2000]);
});

test("autoEnum and setup off: those events are dropped together, nothing is changed", async () => {
  const fetch = fakeSolvimon();
  fetch.addProp({ id: "p_model", reference: "model", type: "ENUM", enum_values: ["glm-5.3"] });
  const errors = [];
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onMeterChange: () => {},
    onError: (e) => errors.push(e), meter: { reference: "ai_usage" } });
  u.track(REAL, { customer: "acme" });
  await u.flush();
  const off = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onError: (e) => errors.push(e),
    meter: { reference: "ai_usage", autoEnum: false } });
  off.track({ ...REAL, id: "gen-2", model: "openai/gpt-7-preview" }, { customer: "acme" });
  off.track({ ...REAL, id: "gen-3" }, { customer: "acme" });
  await off.flush();
  assert.deepEqual(fetch.props.get("model").enum_values, ["glm-5.3"]);
  const dropped = errors.filter((e) => e.events);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].events.length, 3);
  assert.equal(fetch.stored.length, 6);

  const none = fakeSolvimon();
  const errs = [];
  const nosetup = new SolvimonUsage({ apiKey: "k", environment: "test", fetch: none, sleep: noSleep, onError: (e) => errs.push(e),
    meter: { reference: "ai_usage", setup: false } });
  nosetup.track(REAL, { customer: "acme" });
  await nosetup.flush();
  assert.deepEqual(changes(none), []);
  assert.equal(errs.length, 1);
  assert.match(errs[0].message, /404/);
  assert.equal(errs[0].events.length, 3);
});

test("the managed meter's properties are never changed, even when a custom meter uses one", async () => {
  const fetch = fakeSolvimon();
  const llmModel = fetch.addProp({ id: "p_llm_model", reference: "llm_model", type: "ENUM", enum_values: ["glm-5.3"] });
  fetch.meters.set("llm_token_usage", { id: "m_managed", reference: "llm_token_usage", meter_properties: [{ id: llmModel.id, required: true }], meter_values: [] });
  const errors = [];
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onMeterChange: () => {},
    onError: (e) => errors.push(e), meter: { reference: "ai_usage", properties: { model: "llm_model" } } });
  u.track(REAL, { customer: "acme" });
  await u.flush();
  u.track({ ...REAL, id: "gen-2", model: "openai/gpt-7-preview" }, { customer: "acme" });
  await u.flush();
  assert.deepEqual(llmModel.enum_values, ["glm-5.3"]);
  assert.ok(errors.some((e) => /managed meter/.test(e.message)));
  assert.ok(errors.some((e) => e.events?.length === 3));
  assert.equal(fetch.calls.filter((c) => c.method === "PATCH" && c.path.includes("llm_")).length, 0);
});

test("managed mode never calls anything but ingest", async () => {
  const fetch = fakeSolvimon();
  const errors = [];
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "acme" });
  await u.flush();
  assert.deepEqual(fetch.calls.map((c) => c.path), ["events/ingest-list"]);
  assert.equal(errors.length, 1);
});

test("a change ingest never accepts is given up after four waits", async () => {
  const fetch = fakeSolvimon({ lag: 99 });
  fetch.addProp({ id: "p_model", reference: "model", type: "ENUM", enum_values: ["glm-5.3"] });
  const errors = [];
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, sleep: noSleep, onMeterChange: () => {},
    onError: (e) => errors.push(e), meter: { reference: "ai_usage" } });
  u.track(REAL, { customer: "acme" });
  await u.flush();
  u.track({ ...REAL, id: "gen-2", model: "openai/gpt-7-preview" }, { customer: "acme" });
  await u.flush();
  const ingests = fetch.calls.filter((c) => c.path === "events/ingest-list").length;
  assert.ok(ingests <= 12, `${ingests} ingest calls`);
  assert.equal(errors.at(-1).events.length, 3);
});
