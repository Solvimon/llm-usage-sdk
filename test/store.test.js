// The durable store: every chunk is saved before it is sent and removed once Solvimon took it, so an outage longer
// than the retries, or a restart during one, loses nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SolvimonUsage, fileStore } from "../src/index.js";

const REAL = {
  id: "gen-1", model: "z-ai/glm-5.3:free", created: 1797602928,
  usage: { prompt_tokens: 16, completion_tokens: 98, completion_tokens_details: { reasoning_tokens: 89 } },
};

// A Solvimon that is down (network error or 503) until up() is called; it knows the customer "acme" only.
function flaky({ down = "network" } = {}) {
  let isUp = false;
  const stored = [];
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.meter_datas.length);
    if (!isUp) {
      if (down === "network") throw new TypeError("fetch failed");
      return new Response("upstream unavailable", { status: 503, headers: { "X-Request-Id": "req-123" } });
    }
    const n = body.meter_datas.findIndex((e) => e.customer_reference !== "acme");
    if (n >= 0) {
      return new Response(JSON.stringify({ type: "INVALID_REQUEST", code: "RESOURCE_NOT_FOUND", resource_type: "CUSTOMER",
        resource_id: `meter_datas.${n}.customer_reference` }), { status: 404 });
    }
    stored.push(...body.meter_datas);
    return new Response("{}", { status: 200 });
  };
  return Object.assign(fn, { stored, calls, up: () => { isUp = true; } });
}

const dir = () => mkdtempSync(join(tmpdir(), "solvimon-store-"));
const files = (d) => readdirSync(d).filter((n) => n.endsWith(".json"));
const track = (u, n, customer = "acme") => { for (let i = 0; i < n; i++) u.track({ ...REAL, id: `gen-${customer}-${i}` }, { customer }); };
const options = (fetch, store, errors) => ({ apiKey: "k", environment: "test", fetch, store, maxRetries: 2,
  sleep: async () => {}, retryStoredMs: 0, flushAt: 1000, onError: (e) => errors.push(e) });

test("an outage keeps the batches in the store and spends the retries once per flush", async () => {
  const d = dir(), errors = [], fetch = flaky();
  const u = new SolvimonUsage(options(fetch, fileStore(d), errors));
  await u.resendStored(); // nothing kept yet
  track(u, 30); // 90 events: two chunks
  await u.flush();
  assert.deepEqual(fetch.calls, [50, 50, 50]); // the first chunk and its 2 retries; the second is not tried
  assert.equal(files(d).length, 2);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].stored, true);
  assert.equal(errors[0].count, 90);
  assert.match(errors[0].message, /network error: fetch failed; 90 events stay in the store/);

  assert.equal(await u.resendStored(), 0); // still down: one try, nothing lost
  assert.equal(files(d).length, 2);

  track(u, 1); // a flush while something is kept: one try, no retries
  await u.flush();
  assert.deepEqual(fetch.calls, [50, 50, 50, 50, 3]);
  assert.equal(files(d).length, 3);

  fetch.up();
  assert.equal(await u.resendStored(), 93);
  assert.equal(fetch.stored.length, 93);
  assert.equal(files(d).length, 0);
});

test("a restart sends what the last run left in the store", async () => {
  const d = dir(), fetch = flaky();
  const first = new SolvimonUsage(options(fetch, fileStore(d), []));
  track(first, 5);
  await first.shutdown();
  assert.equal(files(d).length, 1);

  fetch.up();
  const second = new SolvimonUsage(options(fetch, fileStore(d), [])); // resends on start
  await second.flush();
  assert.equal(fetch.stored.length, 15);
  assert.equal(files(d).length, 0);
});

test("once Solvimon answers again, the next flush also sends what was kept", async () => {
  const d = dir(), fetch = flaky();
  const u = new SolvimonUsage(options(fetch, fileStore(d), []));
  track(u, 2);
  await u.flush();
  fetch.up();
  track(u, 1, "acme");
  u.track({ ...REAL, id: "new" }, { customer: "acme" });
  await u.flush();
  assert.equal(fetch.stored.length, 12);
  assert.equal(files(d).length, 0);
});

test("each chunk is saved before it is sent and removed after", async () => {
  const log = [], fetch = flaky();
  fetch.up();
  const store = {
    save: async (events) => { log.push(`save ${events.length}`); return "b1"; },
    list: async () => [],
    remove: async (id) => { log.push(`remove ${id}`); },
  };
  const sending = fetch;
  const u = new SolvimonUsage(options(async (url, init) => { log.push("send"); return sending(url, init); }, store, []));
  track(u, 1);
  await u.flush();
  assert.deepEqual(log, ["save 3", "send", "remove b1"]);
});

test("events Solvimon refuses for good are not kept", async () => {
  const d = dir(), errors = [], fetch = flaky();
  fetch.up();
  const u = new SolvimonUsage(options(fetch, fileStore(d), errors));
  track(u, 1, "ghost");
  await u.flush();
  assert.equal(files(d).length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /^Solvimon 404/);
});

test("a store that cannot save does not stop the send", async () => {
  const errors = [], fetch = flaky();
  fetch.up();
  const store = { save: async () => { throw new Error("disk full"); }, list: async () => [], remove: async () => {} };
  const u = new SolvimonUsage(options(fetch, store, errors));
  track(u, 1);
  await u.flush();
  assert.equal(fetch.stored.length, 3);
  assert.match(errors[0].message, /could not save 3 events: disk full/);
});

test("errors carry Solvimon's X-Request-Id; without a store the events go to onError", async () => {
  const errors = [], fetch = flaky({ down: "503" });
  const u = new SolvimonUsage(options(fetch, undefined, errors));
  track(u, 1);
  await u.flush();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /^Solvimon 503 \(X-Request-Id req-123\): upstream unavailable/);
  assert.equal(errors[0].events.length, 3);
});

test("a store without the three methods is a setup error", () => {
  assert.throws(() => new SolvimonUsage({ apiKey: "k", environment: "test", store: { save() {} } }), /store.list/);
});
