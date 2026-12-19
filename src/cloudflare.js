// Cloudflare AI Gateway: live tracking reads the gateway's response headers, the backfill reads its Logs API.
// Both name a call's events after its gateway log id (cf-<log id>-<token type>), and Solvimon keeps the first
// event it gets with a reference, so a call tracked live and read back from the logs is billed once.
import { toGeneration } from "./providers.js";

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
/** The cf-aig-metadata key the wrapper sets and the backfill reads the customer from. */
export const CUSTOMER_KEY = "solvimon_customer";
const MAX_METADATA = 5; // Cloudflare keeps at most 5 metadata entries per request

const header = (headers, name) => {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) ?? undefined;
  const k = Object.keys(headers).find((x) => x.toLowerCase() === name);
  return k === undefined ? undefined : headers[k];
};

/** A gateway response's headers -> { logId, cached }. cached is true for a cache hit: no provider call. */
export function gatewayResponse(headers) {
  const status = header(headers, "cf-aig-cache-status");
  return { logId: header(headers, "cf-aig-log-id") || undefined, cached: String(status || "").toUpperCase() === "HIT" };
}

const parseMeta = (v) => {
  if (!v) return {};
  if (typeof v === "object") return { ...v };
  try { const o = JSON.parse(v); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; }
};

/**
 * The cf-aig-metadata header value with the Solvimon customer added to what the request (or else the
 * client's default headers) already sets, or undefined when it can't be added (no customer, 5 keys taken).
 */
export function metadataHeader(customer, existing) {
  if (customer === undefined || customer === null || customer === "") return undefined;
  const meta = parseMeta(existing);
  if (!(CUSTOMER_KEY in meta) && Object.keys(meta).length >= MAX_METADATA) return undefined;
  meta[CUSTOMER_KEY] = String(customer);
  return JSON.stringify(meta);
}

// Which API a stored response body is in.
function shapeOf(body) {
  if (!body || typeof body !== "object") return undefined;
  if (body.object === "response") return "openai-responses";
  if (body.type === "message" && body.usage) return "anthropic";
  if (body.usageMetadata || body.usage_metadata) return "gemini";
  if (body.usage && (body.object === "chat.completion" || Array.isArray(body.choices))) return "openai";
  return undefined;
}

// A log's token counts in the shape of its provider's own usage block, so the usual split applies.
// Anthropic's tokens_in leaves out cache reads and writes; the others count cache reads in. Gemini's
// tokens_out leaves out reasoning (reasoningTokens), so it is a part of its own there.
function fromCounts(log) {
  const um = log.usage_metadata && typeof log.usage_metadata === "object" ? log.usage_metadata : {};
  const int = (...keys) => { for (const k of keys) { const v = Number(um[k]); if (v > 0) return Math.round(v); } return 0; };
  const cached = int("input_cached_tokens", "cache_read_input_tokens", "cachedContentTokenCount");
  const write = int("input_cache_creation_tokens", "cache_creation_input_tokens");
  const reasoning = int("reasoningTokens", "reasoning_tokens");
  const tin = Number(log.tokens_in) || 0;
  const tout = Number(log.tokens_out) || 0;
  const provider = String(log.provider || "").toLowerCase();
  if (provider === "anthropic") {
    return ["anthropic", { model: log.model, usage: { input_tokens: tin, output_tokens: tout,
      cache_read_input_tokens: cached, cache_creation_input_tokens: write } }];
  }
  if (provider.startsWith("google")) {
    return ["gemini", { modelVersion: log.model, usageMetadata: { promptTokenCount: tin, candidatesTokenCount: tout,
      thoughtsTokenCount: reasoning, cachedContentTokenCount: cached } }];
  }
  return ["openai", { model: log.model, usage: { prompt_tokens: tin, completion_tokens: tout,
    prompt_tokens_details: { cached_tokens: cached }, completion_tokens_details: { reasoning_tokens: reasoning } } }];
}

/**
 * One gateway log entry -> { generation } (named cf-<log id>), { skip } for a failed call or a cache hit, or
 * { warning }. With body (the stored response, from /logs/{id}/response) the tokens are read the way the
 * live wrapper reads them, so both make identical events; without it they come from the log's counts.
 */
export function logToGeneration(log, body) {
  if (!log?.id) return { warning: "log entry has no id" };
  if (log.cached) return { skip: "cached" };
  if (log.success === false) return { skip: "failed" };
  const ctx = { gateway: { provider: log.provider }, requested: log.model, reference: `cf-${log.id}` };
  let parsed = body;
  if (typeof parsed === "string") { try { parsed = JSON.parse(parsed); } catch { parsed = undefined; } }
  const api = shapeOf(parsed);
  let out = api ? toGeneration(api, parsed, ctx) : undefined;
  if (!out?.generation) {
    const [a, synthetic] = fromCounts(log);
    out = toGeneration(a, synthetic, ctx);
  }
  if (out.generation) {
    const created = new Date(log.created_at);
    if (!isNaN(created)) out.generation.created = created;
    if (!Object.values(out.generation.types).some(Boolean)) return { skip: "no tokens" };
  }
  return out;
}

/** The customer a log names in its metadata (CUSTOMER_KEY), or undefined. */
export function customerOfLog(log) {
  return parseMeta(log?.metadata)[CUSTOMER_KEY];
}

/**
 * Read a gateway's logs from `since` up to `until` and queue the usage of every successful, uncached call
 * on `usage` (a SolvimonUsage). Calls already tracked live are not billed again: both use the log id.
 * Resolves to { cursor, logs, tracked, events, skipped } once everything is queued and flushed; pass
 * cursor as the next run's since (since is exclusive).
 *
 * Options: accountId, gatewayId, apiToken (a Cloudflare API token with AI Gateway Read), usage, since
 * (Date or ISO time, default 24 hours ago), until (default now minus settleMs: logs land after the call
 * ends), customer (a string, or a function of the log entry; default the log's solvimon_customer metadata,
 * then usage.defaultCustomer), bodies (default true: read each stored response so tokens split the same as
 * live), maxLogs, fetch.
 */
export async function backfillCloudflare({ accountId, gatewayId, apiToken, usage, since, until, customer,
  bodies = true, settleMs = 5 * 60 * 1000, maxLogs = Infinity, fetch: fetchImpl = globalThis.fetch } = {}) {
  if (!accountId || !gatewayId || !apiToken) throw new Error("backfillCloudflare: accountId, gatewayId and apiToken are required");
  if (!usage?.trackGeneration) throw new Error("backfillCloudflare: usage must be a SolvimonUsage");
  const base = `${CLOUDFLARE_API}/accounts/${encodeURIComponent(accountId)}/ai-gateway/gateways/${encodeURIComponent(gatewayId)}/logs`;
  const headers = { authorization: `Bearer ${apiToken}`, "user-agent": "solvimon-llm-metering" };
  const iso = (d) => new Date(d).toISOString();
  let cursor = iso(since ?? Date.now() - 24 * 3600 * 1000);
  const end = iso(until ?? Date.now() - settleMs);
  const get = async (url) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url, { headers });
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 4) throw new Error(`Cloudflare logs: HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      return res;
    }
  };
  const stats = { cursor, logs: 0, tracked: 0, events: 0, skipped: { noCustomer: 0, noTokens: 0, unmapped: 0 } };
  // since is exclusive, so a run resumed from the last run's cursor starts after its last log. Later pages
  // start 1 ms before the cursor and skip the ids already read there, so logs sharing a millisecond are kept.
  let seen = null;
  while (stats.logs < maxLogs) {
    const from = seen ? new Date(new Date(cursor).getTime() - 1).toISOString() : cursor;
    seen ??= new Set();
    if (from >= end) break;
    const filters = [
      { key: "created_at", operator: "gt", value: [from] }, { key: "created_at", operator: "lt", value: [end] },
      { key: "success", operator: "eq", value: [true] }, { key: "cached", operator: "eq", value: [false] },
    ];
    const qs = new URLSearchParams({ per_page: "50", order_by: "created_at", order_by_direction: "asc", filters: JSON.stringify(filters) });
    const res = await get(`${base}?${qs}`);
    const page = await res.json().catch(() => ({}));
    if (!res.ok || page.success === false) {
      throw new Error(`Cloudflare logs: HTTP ${res.status} ${JSON.stringify(page.errors ?? page).slice(0, 300)}`);
    }
    const logs = (page.result || []).filter((l) => l?.id && !seen.has(l.id));
    if (!logs.length) break;
    for (const log of logs) {
      if (stats.logs >= maxLogs) break;
      stats.logs++;
      let body;
      if (bodies && log.collect_log_payload !== false) {
        const r = await get(`${base}/${encodeURIComponent(log.id)}/response`).catch(() => undefined);
        if (r?.ok) body = await r.text().catch(() => undefined);
      }
      const out = logToGeneration(log, body);
      if (out.skip) stats.skipped.noTokens++;
      else if (!out.generation) { stats.skipped.unmapped++; usage.onError(new Error(`cloudflare log ${log.id}: ${out.warning}`)); }
      else {
        const c = (typeof customer === "function" ? customer(log) : customer) ?? customerOfLog(log) ?? usage.defaultCustomer;
        if (c === undefined || c === null || c === "") stats.skipped.noCustomer++;
        else {
          const n = usage.trackGeneration(out.generation, { customer: c, response: log });
          stats.tracked++;
          stats.events += n;
        }
      }
      if (log.created_at !== cursor) { cursor = log.created_at; seen = new Set(); }
      seen.add(log.id);
    }
    stats.cursor = cursor;
  }
  await usage.flush();
  return stats;
}
