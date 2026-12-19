// Cloudflare AI Gateway: the live wrapper (real OpenAI and Anthropic clients, gateway responses captured from a
// real gateway) and backfillCloudflare (the same gateway's real log entries) must name every call alike.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { withSolvimon, SolvimonUsage, backfillCloudflare, logToGeneration, cloudflareGateway, cloudflareSlug,
  gatewayResponse, customerOfLog } from "../src/index.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/cloudflare.json", import.meta.url)));
const GW = "https://gateway.ai.cloudflare.com/v1/acct1/zz-gw";
const byType = (events) => Object.fromEntries(events.map((e) => [e.meter_properties[3].value, Number(e.meter_values[0].number)]));

function solvimonFetch() {
  const calls = [];
  const fn = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); };
  return Object.assign(fn, { events: () => calls.flatMap((c) => c.meter_datas) });
}
// A provider behind the gateway: answers with the captured responses and their cf-aig headers in turn.
function gatewayFetch(replies) {
  const seen = [];
  let i = 0;
  const fn = async (url, init = {}) => {
    seen.push({ url: String(url), headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : undefined });
    const r = replies[i++ % replies.length];
    return new Response(JSON.stringify(r.response), { status: 200, headers: { "content-type": "application/json", ...r.headers } });
  };
  return Object.assign(fn, { seen });
}
const opts = (fetch, extra = {}) => ({ apiKey: "sk", environment: "test", fetch, onError: (e) => { throw e; }, ...extra });

test("cloudflare: base URLs and model names", () => {
  assert.deepEqual(cloudflareGateway(`${GW}/openai`), { account: "acct1", gateway: "zz-gw", provider: "openai" });
  assert.deepEqual(cloudflareGateway(`${GW}/compat`), { account: "acct1", gateway: "zz-gw", provider: undefined });
  assert.deepEqual(cloudflareGateway("https://api.cloudflare.com/client/v4/accounts/acct1/ai/v1"), { account: "acct1" });
  assert.equal(cloudflareGateway("https://api.openai.com/v1"), undefined);
  assert.equal(cloudflareSlug("workers-ai", "@cf/openai/gpt-oss-20b"), "openai/gpt-oss-20b");
  assert.equal(cloudflareSlug(undefined, "workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast"), "meta/llama-3.3-70b-instruct-fp8-fast");
  assert.equal(cloudflareSlug(undefined, "google-ai-studio/gemini-2.5-flash"), "google/gemini-2.5-flash");
  assert.equal(cloudflareSlug(undefined, "google-vertex-ai/google/gemini-2.5-pro"), "google/gemini-2.5-pro");
  assert.equal(cloudflareSlug("anthropic", "claude-sonnet-5-5"), "anthropic/claude-sonnet-5-5");
  assert.equal(cloudflareSlug("anthropic", "anthropic/claude-opus-4.8"), "anthropic/claude-opus-4.8");
  assert.equal(cloudflareSlug("grok", "grok-5"), "xai/grok-5");
  assert.equal(cloudflareSlug("deepseek-ai", "@cf/deepseek-ai/deepseek-v4.1-flash-1214"), "deepseek/deepseek-v4.1-flash-1214");
  assert.equal(cloudflareSlug("workers-ai", "@cf/ibm-granite/granite-4.0-h-micro"), undefined); // no such maker on the cards
  assert.deepEqual(gatewayResponse(new Headers(fx.calls[1].headers)), { logId: fx.calls[1].headers["cf-aig-log-id"], cached: true });
  assert.equal(customerOfLog({ metadata: '{"solvimon_customer":"acme"}' }), "acme"); // the spec says a string, the API sends an object
  assert.equal(customerOfLog(fx.logs[2]), "zz-probe");
});

test("cloudflare live: events named after the log id, cache hits skipped, customer in cf-aig-metadata", async () => {
  const pf = gatewayFetch(fx.calls);
  const sf = solvimonFetch();
  const errors = [];
  const client = withSolvimon(new OpenAI({ apiKey: "x", baseURL: `${GW}/compat`, fetch: pf,
    defaultHeaders: { "cf-aig-metadata": '{"team":"search"}' } }), opts(sf, { onError: (e) => errors.push(e) }));
  for (const c of fx.calls) {
    await client.chat.completions.create({ model: `workers-ai/${c.response.model}`, messages: [], user: "acme" });
  }
  await client.solvimon.flush();
  const events = sf.events();
  // granite: not on the cards (warning, nothing sent); the cache hit: nothing; gpt-oss: Input + Output.
  assert.deepEqual(events.map((e) => e.reference).sort(),
    [`cf-${fx.calls[2].headers["cf-aig-log-id"]}-input`, `cf-${fx.calls[2].headers["cf-aig-log-id"]}-output`]);
  assert.deepEqual(byType(events), { Input: 79, Output: 75 });
  assert.equal(events[0].meter_properties[0].value, "openai");
  assert.equal(events[0].meter_properties[1].value, "gpt-oss-20b");
  assert.deepEqual(JSON.parse(pf.seen[0].headers.get("cf-aig-metadata")), { team: "search", solvimon_customer: "acme" });
  assert.deepEqual(errors.map((e) => /granite/.test(e.message) ? "granite" : /gpt-oss-20b is not on the openai card/.test(e.message) ? "gpt-oss" : e.message),
    ["granite", "gpt-oss"]); // granite has no maker on the cards; gpt-oss is sent, with the usual not-on-the-card warning
  // The backfill of the same gateway names the gpt-oss call identically: Solvimon keeps the first one only.
  const g = logToGeneration(fx.logs[4], fx.calls[2].response).generation;
  assert.equal(g.reference, `cf-${fx.calls[2].headers["cf-aig-log-id"]}`);
});

test("cloudflare live: unknown model warns instead of throwing", async () => {
  const pf = gatewayFetch([fx.calls[0]]);
  const errors = [];
  const client = withSolvimon(new OpenAI({ apiKey: "x", baseURL: `${GW}/workers-ai/v1`, fetch: pf }),
    opts(solvimonFetch(), { onError: (e) => errors.push(e) }));
  const res = await client.chat.completions.create({ model: "@cf/ibm-granite/granite-4.0-h-micro", messages: [], user: "acme" });
  assert.equal(res.choices[0].message.content, "Hello!");
  assert.match(errors[0].message, /maker of .*granite/);
});

test("cloudflare live: anthropic through the gateway", async () => {
  const msg = { id: "msg_cf1", type: "message", role: "assistant", model: "claude-sonnet-5-5-20261001", content: [{ type: "text", text: "Hi" }],
    stop_reason: "end_turn", usage: { input_tokens: 9, output_tokens: 5, cache_creation_input_tokens: 3429, cache_read_input_tokens: 0 } };
  const pf = gatewayFetch([{ headers: { "cf-aig-log-id": "01a2-anth", "cf-aig-cache-status": "MISS" }, response: msg }]);
  const sf = solvimonFetch();
  const client = withSolvimon(new Anthropic({ apiKey: "x", baseURL: `${GW}/anthropic`, fetch: pf }), opts(sf));
  await client.messages.create({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [], metadata: { user_id: "acme" } });
  await client.solvimon.flush();
  const events = sf.events();
  assert.deepEqual(byType(events), { Input: 9, "Cache Write": 3429, Output: 5 });
  assert.ok(events.every((e) => e.reference.startsWith("cf-01a2-anth-")));
  assert.equal(events[0].meter_properties[1].value, "claude-sonnet-5-5");
  assert.equal(JSON.parse(pf.seen[0].headers.get("cf-aig-metadata")).solvimon_customer, "acme");
  // The log of the same call (no stored body) makes the same events.
  const log = { id: "01a2-anth", created_at: "2026-12-19T11:14:35.929Z", provider: "anthropic", model: "claude-sonnet-5-5-20261001",
    success: true, cached: false, tokens_in: 9, tokens_out: 5, usage_metadata: { input_cache_creation_tokens: 3429, input_cached_tokens: 0 } };
  const g = logToGeneration(log).generation;
  assert.equal(g.reference, "cf-01a2-anth");
  assert.deepEqual(Object.fromEntries(Object.entries(g.types).filter(([, v]) => v)), { Input: 9, "Cache Write": 3429, Output: 5 });
});

test("cloudflare logs: gemini reasoning, cached and failed entries", () => {
  const gem = { id: "g1", created_at: "2026-12-19T10:00:00.000Z", provider: "google-ai-studio", model: "gemini-2.5-flash", success: true,
    cached: false, tokens_in: 9, tokens_out: 21, usage_metadata: { input_tokens: 9, output_tokens: 21, total_tokens: 882, reasoningTokens: 852 } };
  const g = logToGeneration(gem).generation;
  assert.deepEqual([g.provider, g.model], ["google", "gemini-2.5-flash"]);
  assert.deepEqual(Object.fromEntries(Object.entries(g.types).filter(([, v]) => v)), { Input: 9, Output: 21, Reasoning: 852 });
  assert.deepEqual(logToGeneration(fx.logs[3]), { skip: "cached" });
  assert.deepEqual(logToGeneration(fx.logs[0]), { skip: "failed" });
});

// A fake Cloudflare API over the captured logs: honours the created_at / success / cached filters and paging.
function cloudflareApi(logs, bodies = {}) {
  const seen = [];
  const fn = async (url, init) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, auth: init.headers.authorization });
    const m = u.pathname.match(/\/logs\/([^/]+)\/response$/);
    if (m) return bodies[m[1]] ? new Response(JSON.stringify(bodies[m[1]]), { status: 200 }) : new Response("{}", { status: 404 });
    const filters = JSON.parse(u.searchParams.get("filters") || "[]");
    const ok = (l) => filters.every((f) => {
      const v = l[f.key], x = f.value[0];
      return f.operator === "gt" ? v > x : f.operator === "lt" ? v < x : v === x;
    });
    const per = Number(u.searchParams.get("per_page"));
    const result = logs.filter(ok).sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, per);
    return new Response(JSON.stringify({ success: true, result }), { status: 200 });
  };
  return Object.assign(fn, { seen });
}

test("cloudflare backfill: real logs; live-tracked calls keep the same references; cursor resumes", async () => {
  const sf = solvimonFetch();
  const usage = new SolvimonUsage(opts(sf, { onError: () => {} }));
  const gptBody = fx.calls[2].response;
  const api = cloudflareApi(fx.logs, { [fx.logs[4].id]: gptBody });
  const out = await backfillCloudflare({ accountId: "acct1", gatewayId: "zz-gw", apiToken: "cf-token", usage, fetch: api,
    since: "2026-12-19T00:00:00Z", until: "2026-12-20T00:00:00Z" });
  // The fake returns only successful, uncached logs: granite (not on the cards) and gpt-oss.
  assert.equal(out.logs, 2);
  assert.equal(out.tracked, 1);
  assert.equal(out.skipped.unmapped, 1);
  assert.equal(out.cursor, fx.logs[4].created_at);
  const id = fx.logs[4].id;
  assert.deepEqual(sf.events().map((e) => e.reference).sort(), [`cf-${id}-input`, `cf-${id}-output`]);
  assert.equal(sf.events()[0].customer_reference, "zz-probe");
  assert.equal(sf.events()[0].timestamp, "2026-12-19T11:14:36Z");
  assert.equal(api.seen[0].auth, "Bearer cf-token");

  // Next run from the cursor: nothing new.
  const again = await backfillCloudflare({ accountId: "acct1", gatewayId: "zz-gw", apiToken: "t", usage, fetch: api,
    since: out.cursor, until: "2026-12-20T00:00:00Z" });
  assert.equal(again.logs, 0);
});

test("cloudflare backfill: pages through more than 50 logs, same millisecond across a page edge", async () => {
  const logs = Array.from({ length: 120 }, (_, i) => ({
    id: `L${String(i).padStart(3, "0")}`, created_at: `2026-12-19T10:00:${String(Math.floor(i / 2)).padStart(2, "0")}.000Z`,
    provider: "openai", model: "gpt-5.5", success: true, cached: false, tokens_in: 10, tokens_out: 2, metadata: { solvimon_customer: "acme" },
  }));
  const sf = solvimonFetch();
  const usage = new SolvimonUsage(opts(sf, { flushAt: 1000 }));
  const out = await backfillCloudflare({ accountId: "a", gatewayId: "g", apiToken: "t", usage, fetch: cloudflareApi(logs),
    bodies: false, since: "2026-12-19T00:00:00Z", until: "2026-12-20T00:00:00Z" });
  assert.equal(out.logs, 120);
  assert.equal(new Set(sf.events().map((e) => e.reference)).size, 240);
});
