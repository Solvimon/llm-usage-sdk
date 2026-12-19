// The sender against a fake Solvimon that answers like the real API (error bodies copied from the test sandbox,
// 2026-12-19): a request is refused whole when one event is bad, and the error names that event.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SolvimonUsage } from "../src/index.js";

const REAL = {
  id: "gen-1", model: "z-ai/glm-5.3:free", created: 1797602928,
  usage: { prompt_tokens: 16, completion_tokens: 98, completion_tokens_details: { reasoning_tokens: 89 } },
};

function fakeSolvimon({ customers = [], tokenTypes = ["Input", "Output", "Reasoning"] } = {}) {
  const known = new Set(customers);
  const stored = [];
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith("/customers")) {
      if (known.has(body.reference)) return new Response('{"type":"INVALID_REQUEST","code":"INVALID_FIELD","field":"reference","message":"reference already in use"}', { status: 400 });
      known.add(body.reference);
      return new Response(JSON.stringify({ id: "cust_1", ...body }), { status: 201 });
    }
    for (const [n, e] of body.meter_datas.entries()) {
      if (!known.has(e.customer_reference)) {
        return new Response(JSON.stringify({
          type: "INVALID_REQUEST", code: "RESOURCE_NOT_FOUND", field: e.customer_reference,
          message: "The requested resource was not found", resource_id: `meter_datas.${n}.customer_reference`,
          resource_type: "CUSTOMER",
        }), { status: 404 });
      }
      const type = e.meter_properties.find((p) => p.reference === "llm_token_type").value;
      if (!tokenTypes.includes(type)) {
        return new Response(JSON.stringify({
          type: "INVALID_REQUEST", code: "INVALID_FIELD", field: `meter_datas.${n}..meter_properties.3.value`,
          message: `provided value (${type}) is not in the list of possible ENUMs defined in the meter property.`,
        }), { status: 400 });
      }
    }
    stored.push(...body.meter_datas);
    return new Response("{}", { status: 200 });
  };
  return Object.assign(fn, { calls, stored, known });
}

const refs = (events) => events.map((e) => e.reference).sort();

test("an unknown customer no longer sinks the other customers' events", async () => {
  const errors = [];
  const fetch = fakeSolvimon({ customers: ["acme"] });
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "acme" });
  u.track({ ...REAL, id: "gen-2" }, { customer: "ghost" });
  u.track({ ...REAL, id: "gen-3" }, { customer: "ghost" });
  await u.flush();
  assert.equal(fetch.stored.length, 3); // acme's three token types
  assert.ok(fetch.stored.every((e) => e.customer_reference === "acme"));
  assert.equal(errors.length, 1); // ghost's six events dropped together, in one report
  assert.equal(errors[0].events.length, 6);
  assert.match(errors[0].message, /^Solvimon 404/);
  assert.equal(fetch.calls.filter((c) => c.url.endsWith("/customers")).length, 0); // not created unless asked
});

test("a property value the meter does not know drops only that event", async () => {
  const errors = [];
  const fetch = fakeSolvimon({ customers: ["acme"], tokenTypes: ["Input", "Output"] });
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "acme" });
  await u.flush();
  assert.deepEqual(refs(fetch.stored), ["or-gen-1-input", "or-gen-1-output"]);
  assert.deepEqual(errors.map((e) => e.events.map((x) => x.reference)), [["or-gen-1-reasoning"]]);
});

test("createCustomer: true creates an ACTIVE processing-only customer once, then sends its events", async () => {
  const errors = [];
  const fetch = fakeSolvimon({ customers: ["acme"] });
  const u = new SolvimonUsage({ apiKey: "k", environment: "live", fetch, createCustomer: true, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "ghost" });
  u.track({ ...REAL, id: "gen-2" }, { customer: "acme" });
  await u.flush();
  u.track({ ...REAL, id: "gen-3" }, { customer: "ghost" });
  await u.flush();
  assert.deepEqual(errors, []);
  assert.equal(fetch.stored.length, 9);
  const creates = fetch.calls.filter((c) => c.url.endsWith("/customers"));
  assert.equal(creates.length, 1);
  assert.equal(creates[0].url, "https://api.solvimon.com/v1/customers");
  assert.deepEqual(creates[0].body, { reference: "ghost", type: "ORGANIZATION", status: "ACTIVE", roles: ["PROCESSING_ONLY"], organization: { legal_name: "ghost" } });
});

test("createCustomer as a function: its body, its own creation, or no", async () => {
  const errors = [];
  const fetch = fakeSolvimon();
  const seen = [];
  const u = new SolvimonUsage({
    apiKey: "k", environment: "test", fetch, onError: (e) => errors.push(e),
    createCustomer: async (reference) => {
      seen.push(reference);
      if (reference === "acme") return { type: "INDIVIDUAL", individual: { name: "Acme" }, reference: "ignored" };
      if (reference === "self") { fetch.known.add("self"); return true; }
      if (reference === "billed") return { type: "ORGANIZATION", organization: { legal_name: "B" }, roles: ["DEFAULT"] };
      return null;
    },
  });
  u.track(REAL, { customer: "acme" });
  u.track({ ...REAL, id: "gen-2" }, { customer: "self" });
  u.track({ ...REAL, id: "gen-3" }, { customer: "nope" });
  u.track({ ...REAL, id: "gen-4" }, { customer: "billed" });
  await u.flush();
  assert.deepEqual(seen.sort(), ["acme", "billed", "nope", "self"]);
  const own = fetch.calls.find((c) => c.url.endsWith("/customers") && c.body.reference === "billed");
  assert.deepEqual(own.body.roles, ["DEFAULT"]); // the function's own roles win
  const create = fetch.calls.find((c) => c.url.endsWith("/customers"));
  assert.deepEqual(create.body, { status: "ACTIVE", roles: ["PROCESSING_ONLY"], type: "INDIVIDUAL", individual: { name: "Acme" }, reference: "acme" });
  assert.deepEqual([...new Set(fetch.stored.map((e) => e.customer_reference))].sort(), ["acme", "billed", "self"]);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].events.every((e) => e.customer_reference === "nope"));
});

test("a customer that cannot be created is reported once and its events dropped", async () => {
  const errors = [];
  const base = fakeSolvimon();
  const fetch = Object.assign(async (url, init) => (url.endsWith("/customers")
    ? new Response('{"message":"missing permission CUSTOMER.CREATE"}', { status: 403 })
    : base(url, init)), { calls: base.calls });
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, createCustomer: true, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "ghost" });
  await u.flush();
  u.track({ ...REAL, id: "gen-2" }, { customer: "ghost" });
  await u.flush();
  assert.equal(base.stored.length, 0);
  assert.equal(errors.filter((e) => /could not create customer ghost: 403/.test(e.message)).length, 1);
  assert.equal(errors.filter((e) => e.events).length, 2);
});

test("a customer that still is not found after creating it is not resent in a loop", async () => {
  const errors = [];
  const fetch = fakeSolvimon();
  const loose = Object.assign(async (url, init) => (url.endsWith("/customers") ? new Response("{}", { status: 201 }) : fetch(url, init)), {});
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch: loose, createCustomer: true, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "ghost" });
  await u.flush();
  assert.equal(fetch.calls.length, 2); // first send, one resend after creating
  assert.equal(errors.length, 1);
  assert.equal(errors[0].events.length, 3);
});

test("an error that names no event still drops the whole request", async () => {
  const errors = [];
  const fetch = async () => new Response('{"code":"UNAUTHORIZED"}', { status: 401 });
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "acme" });
  await u.flush();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].events.length, 3);
});

test("a customer another process created meanwhile is not reported, and its events go", async () => {
  const errors = [];
  const api = fakeSolvimon();
  let first = true;
  // Ingest says unknown, then someone else creates the customer before our create call lands.
  const fetch = async (url, init) => {
    if (url.endsWith("/customers") && first) { first = false; api.known.add(JSON.parse(init.body).reference); }
    return api(url, init);
  };
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, createCustomer: true, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "ghost" });
  await u.flush();
  assert.deepEqual(errors, []);
  assert.equal(api.stored.length, 3);
});

test("a refused property value drops every event that has it, in one go", async () => {
  const errors = [];
  const fetch = fakeSolvimon({ customers: ["acme"], tokenTypes: ["Input", "Output"] });
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, onError: (e) => errors.push(e) });
  u.track(REAL, { customer: "acme" });
  u.track({ ...REAL, id: "gen-2" }, { customer: "acme" });
  await u.flush();
  assert.equal(fetch.calls.length, 2); // refused once, then sent without both Reasoning events
  assert.deepEqual(refs(fetch.stored), ["or-gen-1-input", "or-gen-1-output", "or-gen-2-input", "or-gen-2-output"]);
  assert.deepEqual(errors.map((e) => refs(e.events)), [["or-gen-1-reasoning", "or-gen-2-reasoning"]]);
});

test("batches are split at Solvimon's limit of 50 events per request", async () => {
  const errors = [];
  const fetch = fakeSolvimon({ customers: ["acme"] });
  const u = new SolvimonUsage({ apiKey: "k", environment: "test", fetch, flushAt: 1000, onError: (e) => errors.push(e) });
  for (let i = 0; i < 21; i++) u.track({ ...REAL, id: `gen-${i}` }, { customer: "acme" }); // 63 events
  await u.flush();
  assert.deepEqual(fetch.calls.map((c) => c.body.meter_datas.length), [50, 13]);
  assert.equal(fetch.stored.length, 63);
  assert.deepEqual(errors, []);
});
