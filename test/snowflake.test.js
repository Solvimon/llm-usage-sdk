// Snowflake Cortex: the live wrapper (a real OpenAI client against Cortex-shaped responses) and backfillSnowflake
// (rows as the SQL API returns them) must name every call alike. The data is captured from a
// Cortex account (see the fixture's note).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { withSolvimon, SolvimonUsage, backfillSnowflake, snowflakeRowToGeneration, splitGranular, snowflakeAccount,
  snowflakeSlug } from "../src/index.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/snowflake.json", import.meta.url)));
const HOST = "https://org1-acct1.snowflakecomputing.com";
const byType = (events) => Object.fromEntries(events.map((e) => [e.meter_properties[3].value, Number(e.meter_values[0].number)]));
const lower = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v]));
function solvimonFetch() {
  const calls = [];
  const fn = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); };
  return Object.assign(fn, { events: () => calls.flatMap((c) => c.meter_datas) });
}
const opts = (fetch, extra = {}) => ({ apiKey: "sk", environment: "test", fetch, onError: (e) => { throw e; }, ...extra });

test("snowflake: base URLs, model names and token splits", () => {
  assert.deepEqual(snowflakeAccount(`${HOST}/api/v2/cortex/v1`), { host: HOST });
  assert.equal(snowflakeAccount(`${HOST}/api/v2/statements`), undefined);
  assert.equal(snowflakeAccount("https://api.openai.com/v1"), undefined);
  assert.equal(snowflakeSlug("claude-haiku-4-5"), "anthropic/claude-haiku-4-5");
  assert.equal(snowflakeSlug("claude-3-7-sonnet"), "anthropic/claude-sonnet-3-7");
  assert.equal(snowflakeSlug("openai-gpt-4.1"), "openai/gpt-4.1");
  assert.equal(snowflakeSlug("openai-o4-mini"), "openai/o4-mini");
  assert.equal(snowflakeSlug("llama3.1-8b"), "meta/llama-3.1-8b");
  assert.equal(snowflakeSlug("snowflake-llama-3.3-70b"), "meta/llama-3.3-70b");
  assert.equal(snowflakeSlug("snowflake-arctic"), undefined);
  assert.deepEqual(splitGranular('{"input":20,"cache_read_input":1000,"cache_write_input":5,"output":4}'),
    { input: 20, cached: 1000, write: 5, output: 4, reasoning: 0 });
  assert.equal(splitGranular("{}"), undefined);
});

test("snowflake live: events named after x-snowflake-request-id, model from the request", async () => {
  let i = 0;
  const cortex = async () => {
    const c = fx.calls[i++];
    return new Response(JSON.stringify(c.response), { status: 200, headers: { "content-type": "application/json", ...c.headers } });
  };
  const sf = solvimonFetch();
  const errors = [];
  const client = withSolvimon(new OpenAI({ apiKey: "pat", baseURL: `${HOST}/api/v2/cortex/v1`, fetch: cortex }),
    opts(sf, { onError: (e) => errors.push(e.message) }));
  for (const c of fx.calls) await client.chat.completions.create({ model: c.model, messages: [], user: "acme" });
  await client.solvimon.flush();
  const ev = sf.events();
  // Claude: prompt_tokens leaves out the 13862 cached tokens, and Cortex calls this cache write cached_tokens.
  // Input and Output are billed; the cache tokens are left to the backfill, which knows their type.
  const haiku = ev.filter((e) => e.reference.startsWith("sf-cfda3435-f871-48de-98ad-dcf9f72d0938-"));
  assert.deepEqual(byType(haiku), { Input: 15, Output: 6 });
  assert.equal(haiku[0].meter_properties[1].value, "claude-haiku-4-5");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /13862 cached tokens .* not billed live/);
  // OpenAI models count the cache inside prompt_tokens, as on OpenAI.
  const gpt = ev.filter((e) => e.reference.startsWith("sf-ad3d5721-"));
  assert.equal(`${gpt[0].meter_properties[0].value}/${gpt[0].meter_properties[1].value}`, "openai/gpt-5-mini");
  assert.deepEqual(byType(gpt), { Input: 59, "Cached Input": 13824, Output: 11, Reasoning: 64 });
});

test("snowflake live: the Anthropic client on Cortex's Messages API is exact", async () => {
  const m = fx.anthropic_messages[0];
  const cortex = async (url) => {
    assert.equal(String(url), `${HOST}/api/v2/cortex/v1/messages`);
    return new Response(JSON.stringify(m.response), { status: 200, headers: { "content-type": "application/json", ...m.headers } });
  };
  const sf = solvimonFetch();
  const client = withSolvimon(new Anthropic({ authToken: "pat", apiKey: null, baseURL: `${HOST}/api/v2/cortex`, fetch: cortex }),
    opts(sf, { customer: "acme" }));
  await client.messages.create({ model: "claude-haiku-4-5", max_tokens: 10, messages: [] });
  await client.solvimon.flush();
  const ev = sf.events();
  assert.ok(ev.every((e) => e.reference.startsWith("sf-cd93c796-af90-4333-b439-de5ccbc9b22b-")));
  assert.deepEqual(byType(ev), { Input: 15, "Cache Write": 13866, Output: 6 });
});

test("snowflake rows: REST and AI SQL rows to generations", () => {
  const a = snowflakeRowToGeneration({ ...lower(fx.rest_rows[0]), source: "rest" }).generation;
  assert.equal(a.reference, "sf-cfda3435-f871-48de-98ad-dcf9f72d0938");
  assert.deepEqual(a.types, { Input: 15, "Cached Input": 0, "Cache Write": 13862, "Cache Write 1h": 0, Output: 6, Reasoning: 0 });
  assert.equal(a.created.toISOString(), "2026-12-19T13:00:00.000Z"); // START_TIME is the hour the request fell in
  const q = snowflakeRowToGeneration({ ...lower(fx.aisql_rows[0]), source: "aisql" }).generation;
  assert.equal(q.reference, "sfq-01c92cf0-0005-3d52-0000-0004214a52f9-AI_COMPLETE-llama3.1-8b-1797685200000");
  assert.equal(`${q.provider}/${q.model}`, "meta/llama-3.1-8b");
  assert.match(snowflakeRowToGeneration({ ...lower(fx.rest_rows[2]) }).warning, /snowflake-arctic/);
  assert.equal(snowflakeRowToGeneration({ ...lower(fx.rest_rows[2]) }, { "snowflake-arctic": "openai/gpt-4.1" }).generation.model, "gpt-4.1");
  assert.match(snowflakeRowToGeneration({ id: "x", tokens: "9", tokens_granular: null }).warning, /no token split/);
  assert.equal(snowflakeRowToGeneration({ id: "x", tokens: "0", tokens_granular: null }).skip, "no tokens");
});

// The SQL API: POST answers 202 (still running), the handle answers with partition 0, partition 1 holds the rest.
function sqlApi(rows) {
  const cols = Object.keys(rows[0]).map((name) => ({ name }));
  const data = rows.map((r) => cols.map((c) => r[c.name]));
  const seen = [];
  const fn = async (url, init = {}) => {
    seen.push({ url: String(url), init });
    const u = new URL(url);
    if (init.method === "POST") return Response.json({ statementHandle: "h1", message: "Asynchronous execution in progress." }, { status: 202 });
    const meta = { rowType: cols, partitionInfo: [{ rowCount: 2 }, { rowCount: data.length - 2 }] };
    if (u.searchParams.get("partition") === "1") return Response.json({ data: data.slice(2) });
    return Response.json({ statementHandle: "h1", resultSetMetaData: meta, data: data.slice(0, 2) });
  };
  return Object.assign(fn, { seen });
}

test("backfillSnowflake: polls, reads every partition, names events like the live path", async () => {
  const api = sqlApi(fx.rest_rows);
  const sf = solvimonFetch();
  const errors = [];
  const usage = new SolvimonUsage(opts(sf, { defaultCustomer: "acme", onError: (e) => errors.push(e) }));
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);
  try {
    const out = await backfillSnowflake({ host: `${HOST}/`, token: "pat", warehouse: "WH", usage, fetch: api,
      since: "2026-12-19T00:00:00Z", until: "2026-12-20T00:00:00Z" });
    assert.deepEqual(out, { cursor: "2026-12-19T17:06:42.789Z", rows: 3, tracked: 2, events: 6,
      skipped: { noCustomer: 0, noTokens: 0, unmapped: 1 } });
  } finally { globalThis.setTimeout = realTimeout; }
  const post = JSON.parse(api.seen[0].init.body);
  assert.match(post.statement, /CORTEX_REST_API_USAGE_HISTORY/);
  assert.equal(post.warehouse, "WH");
  assert.equal(post.bindings["1"].value, String(Date.parse("2026-12-19T00:00:00Z")));
  assert.equal(api.seen[0].init.headers["x-snowflake-authorization-token-type"], "PROGRAMMATIC_ACCESS_TOKEN");
  assert.equal(api.seen[1].url, `${HOST}/api/v2/statements/h1`);
  const ev = sf.events();
  assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith("sf-cfda3435"))), { Input: 15, "Cache Write": 13862, Output: 6 });
  assert.deepEqual(byType(ev.filter((e) => e.reference.startsWith("sf-ad3d5721"))), { Input: 59, "Cached Input": 13824, Output: 75 });
  assert.equal(ev.find((e) => e.reference.startsWith("sf-ad3d5721")).customer_reference, "zz-probe");
  assert.equal(ev.find((e) => e.reference.startsWith("sf-cfda3435")).customer_reference, "acme");
  assert.equal(errors.length, 1);
});

test("backfillSnowflake aisql: customer from the query tag", async () => {
  const sf = solvimonFetch();
  const usage = new SolvimonUsage(opts(sf));
  const api = async (url, init = {}) => Response.json({ statementHandle: "h2",
    resultSetMetaData: { rowType: Object.keys(fx.aisql_rows[0]).map((name) => ({ name })) },
    data: fx.aisql_rows.map((r) => Object.values(r)) });
  const out = await backfillSnowflake({ host: HOST, token: "pat", usage, fetch: api, source: "aisql",
    since: "2026-12-19T00:00:00Z", until: "2026-12-20T00:00:00Z" });
  assert.equal(out.tracked, 1);
  const ev = sf.events();
  assert.deepEqual(byType(ev), { Input: 17, Output: 5 });
  assert.equal(ev[0].customer_reference, "zz-sdk-autocreate-20261219-a");
});
