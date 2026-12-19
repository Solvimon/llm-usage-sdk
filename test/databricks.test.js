// Databricks Model Serving: the live wrapper (a real OpenAI client against captured Databricks responses) and
// backfillDatabricks (rows as system.serving.endpoint_usage returns them) must name every call alike.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import OpenAI from "openai";
import { withSolvimon, SolvimonUsage, backfillDatabricks, rowToGeneration, customerOfRow, databricksWorkspace,
  databricksSlug } from "../src/index.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/databricks.json", import.meta.url)));
const HOST = "https://dbc-1234.cloud.databricks.com";
const byType = (events) => Object.fromEntries(events.map((e) => [e.meter_properties[3].value, Number(e.meter_values[0].number)]));
function solvimonFetch() {
  const calls = [];
  const fn = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); };
  return Object.assign(fn, { events: () => calls.flatMap((c) => c.meter_datas) });
}
const opts = (fetch, extra = {}) => ({ apiKey: "sk", environment: "test", fetch, onError: (e) => { throw e; }, ...extra });

test("databricks: base URLs and endpoint names", () => {
  assert.deepEqual(databricksWorkspace(`${HOST}/serving-endpoints`), { host: HOST });
  assert.deepEqual(databricksWorkspace("https://adb-1.7.azuredatabricks.net/serving-endpoints"), { host: "https://adb-1.7.azuredatabricks.net" });
  assert.equal(databricksWorkspace(`${HOST}/api/2.0`), undefined);
  assert.equal(databricksWorkspace("https://api.openai.com/v1"), undefined);
  assert.equal(databricksSlug("databricks-gpt-5-4-nano"), "openai/gpt-5-4-nano");
  assert.equal(databricksSlug("system.ai.databricks-claude-haiku-5-5"), "anthropic/claude-haiku-5-5");
  assert.equal(databricksSlug("databricks-meta-llama-3-3-70b-instruct"), "meta/llama-3-3-70b-instruct");
  assert.equal(databricksSlug("databricks-qwen35-122b-a10b"), "alibaba/qwen3.5-122b-a10b");
  assert.equal(databricksSlug("databricks-gte-large-en"), undefined);
  assert.equal(customerOfRow(fx.rows[1]), "zz-probe");
});

test("databricks live: events named after x-request-id, request tagged with customer and endpoint", async () => {
  const seen = [];
  let i = 0;
  const dbFetch = async (url, init) => {
    seen.push(JSON.parse(init.body));
    const c = fx.calls[i++];
    return new Response(JSON.stringify(c.response), { status: 200, headers: { "content-type": "application/json", ...c.headers } });
  };
  const sf = solvimonFetch();
  const errors = [];
  const client = withSolvimon(new OpenAI({ apiKey: "dapi", baseURL: `${HOST}/serving-endpoints`, fetch: dbFetch }),
    opts(sf, { onError: (e) => errors.push(e) }));
  for (const c of fx.calls) await client.chat.completions.create({ model: c.endpoint, messages: [], user: "acme", usage_context: { team: "search" } });
  await client.solvimon.flush();
  assert.deepEqual(seen[0].usage_context, { team: "search", solvimon_endpoint: "databricks-gpt-5-4-nano", solvimon_customer: "acme" });
  const ev = sf.events();
  const nano = ev.filter((e) => e.reference.startsWith("dbx-710d6316-1600-4147-9346-508820585811-"));
  assert.deepEqual(byType(nano), { Input: 16, Output: 4 });
  assert.equal(nano[0].meter_properties[1].value, "gpt-5.4-nano");
  const oss = ev.filter((e) => e.reference.startsWith("dbx-6acdb9fb-c0a5-4351-a7f9-5068b8baaa77-"));
  assert.deepEqual(byType(oss), { Input: 15, "Cached Input": 96, Output: 69 });
  assert.equal(oss[0].meter_properties[0].value, "openai");
  assert.match(errors[0]?.message ?? "", /gpt-oss-20b is not on the openai card/);
});

test("databricks rows: model from served_entities, then usage_context, then endpoints", () => {
  const a = rowToGeneration(fx.rows[0]).generation;
  assert.equal(a.reference, "dbx-710d6316-1600-4147-9346-508820585811");
  assert.equal(a.model, "gpt-5.4-nano");
  assert.equal(a.created.toISOString(), "2026-12-19T12:29:54.608Z");
  const b = rowToGeneration(fx.rows[1]).generation;
  assert.equal(`${b.provider}/${b.model}`, "openai/gpt-oss-20b");
  assert.match(rowToGeneration(fx.rows[2]).warning, /e7fd403d59b233d683ef6bacac210cf1/);
  assert.equal(rowToGeneration(fx.rows[2], { e7fd403d59b233d683ef6bacac210cf1: "databricks-gemini-3-1-flash-lite" }).generation.model, "gemini-3.1-flash-lite");
  assert.equal(rowToGeneration({ ...fx.rows[0], input_token_count: "0", output_token_count: "0" }).skip, "no tokens");
});

test("backfillDatabricks: pages through the statements API and names events like the live path", async () => {
  const posted = [];
  const sqlFetch = async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST") {
      posted.push(JSON.parse(init.body));
      return Response.json({ statement_id: "st1", status: { state: "PENDING" } });
    }
    assert.equal(u, `${HOST}/api/2.0/sql/statements/st1`);
    const cols = Object.keys(fx.rows[0]).map((name) => ({ name }));
    return Response.json({ statement_id: "st1", status: { state: "SUCCEEDED" }, manifest: { schema: { columns: cols } },
      result: { data_array: [...fx.rows].sort((x, y) => x.request_time_ms - y.request_time_ms).map((r) => cols.map((c) => r[c.name])) } });
  };
  const sf = solvimonFetch();
  const errors = [];
  const usage = new SolvimonUsage(opts(sf, { defaultCustomer: "acme", onError: (e) => errors.push(e) }));
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);
  try {
    const out = await backfillDatabricks({ host: `${HOST}/`, token: "dapi", warehouseId: "wh1", usage, fetch: sqlFetch,
      since: "2026-12-19T12:00:00Z", until: "2026-12-19T13:00:00Z" });
    assert.deepEqual(out, { cursor: "2026-12-19T12:29:55.101Z", rows: 3, tracked: 2, events: 4,
      skipped: { noCustomer: 0, noTokens: 0, unmapped: 1 } });
  } finally { globalThis.setTimeout = realTimeout; }
  const p = Object.fromEntries(posted[0].parameters.map((x) => [x.name, x.value]));
  assert.equal(p.after_ms, String(Date.parse("2026-12-19T12:00:00Z")));
  assert.equal(posted[0].warehouse_id, "wh1");
  const ev = sf.events();
  assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith("dbx-6acdb9fb"))), { Input: 111, Output: 69 });
  assert.equal(ev.find((e) => e.reference.startsWith("dbx-6acdb9fb")).customer_reference, "zz-probe");
  assert.equal(ev.find((e) => e.reference.startsWith("dbx-710d6316")).customer_reference, "acme");
  assert.equal(errors.length, 1);
});
