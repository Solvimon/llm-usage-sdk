// Snowflake Cortex: live tracking reads the x-snowflake-request-id header of the Cortex REST API (its
// OpenAI-compatible endpoint), and the backfill reads SNOWFLAKE.ACCOUNT_USAGE through the SQL API:
// CORTEX_REST_API_USAGE_HISTORY (REST calls, one row per request) and CORTEX_AISQL_USAGE_HISTORY (AI_COMPLETE and the
// other AI SQL functions, per query). A REST call is named sf-<request id>-<token type> both ways, and Solvimon keeps
// the first event it gets with a reference, so a call tracked live and read back from the view is billed once.
//
// Tested against a Cortex-enabled account on 2026-12-19. The views bucket rows by hour (START_TIME, USAGE_TIME).
import { resolveModel, snowflakeSlug, tokenSplit } from "./providers.js";
import { CUSTOMER_KEY } from "./cloudflare.js";

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const parse = (v) => {
  if (!v) return undefined;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return undefined; }
};

/**
 * A usage view's TOKENS_GRANULAR ({"input": 120, "output": 40, "cache_read_input": 900, ...}) -> token counts per
 * type, or undefined when it names none. Each key is its own bucket: cache reads and writes are not inside input.
 */
export function splitGranular(granular) {
  const parts = { input: 0, cached: 0, write: 0, output: 0, reasoning: 0 };
  let seen = false;
  const walk = (o) => {
    for (const [key, v] of Object.entries(o ?? {})) {
      if (v && typeof v === "object") { walk(v); continue; }
      const k = key.toLowerCase();
      const slot = /cache.*read|cached/.test(k) ? "cached" : /cache.*(write|creat)/.test(k) ? "write"
        : /reason|thinking/.test(k) ? "reasoning" : /output|completion/.test(k) ? "output"
          : /input|prompt/.test(k) ? "input" : undefined;
      if (slot) { parts[slot] += num(v); seen = true; }
    }
  };
  walk(parse(granular));
  return seen ? parts : undefined;
}

/** The customer a row's QUERY_TAG names: JSON {"solvimon_customer": ...}, or "solvimon_customer=<ref>". */
export function customerOfTag(tag) {
  if (!tag) return undefined;
  const o = parse(tag);
  if (o && typeof o === "object" && o[CUSTOMER_KEY]) return String(o[CUSTOMER_KEY]);
  return String(tag).match(new RegExp(`(?:^|[;,&\\s])${CUSTOMER_KEY}=([^;,&\\s]+)`))?.[1];
}

/**
 * One usage row (as backfillSnowflake selects it) -> { generation }, { skip } or { warning }.
 * modelMap: Cortex model name -> "maker/model", for models the SDK can't place.
 */
export function snowflakeRowToGeneration(row, modelMap = {}) {
  if (!row?.id) return { warning: "usage row has no id" };
  const parts = splitGranular(row.tokens_granular);
  if (!parts) {
    return num(row.tokens) ? { warning: `row ${row.id} has no token split (TOKENS_GRANULAR): can't price ${row.tokens} tokens` }
      : { skip: "no tokens" };
  }
  if (!Object.values(parts).some(Boolean)) return { skip: "no tokens" };
  const slug = modelMap[row.model_name] ?? snowflakeSlug(row.model_name);
  if (!slug) return { warning: `can't tell the maker of Cortex model ${row.model_name}: pass modelMap: { "${row.model_name}": "maker/model" }` };
  const resolved = resolveModel(slug);
  if (!resolved.provider) return { warning: `provider of ${row.model_name} is not on the managed rate cards` };
  const t = new Date(num(row.time_ms));
  return {
    generation: {
      reference: row.source === "aisql" ? `sfq-${row.id}` : `sf-${row.id}`,
      provider: resolved.provider, model: resolved.model, known: resolved.known,
      created: isNaN(t) ? undefined : t, tier: undefined, ...tokenSplit(parts), cost: {},
    },
  };
}

// Both views as one row shape; id orders rows within a millisecond so pages never skip or repeat one.
const SOURCES = {
  rest: `SELECT REQUEST_ID AS id, DATE_PART(epoch_millisecond, START_TIME) AS time_ms, MODEL_NAME AS model_name,
      TOKENS AS tokens, TO_JSON(TOKENS_GRANULAR) AS tokens_granular, QUERY_TAG AS query_tag, USER_ID AS user_id,
      NULL AS function_name
    FROM SNOWFLAKE.ACCOUNT_USAGE.CORTEX_REST_API_USAGE_HISTORY WHERE START_TIME >= TO_TIMESTAMP_LTZ(?, 3)`,
  aisql: `SELECT CONCAT_WS('-', QUERY_ID, FUNCTION_NAME, MODEL_NAME, DATE_PART(epoch_millisecond, USAGE_TIME)) AS id,
      DATE_PART(epoch_millisecond, USAGE_TIME) AS time_ms, MODEL_NAME AS model_name, TOKENS AS tokens,
      TO_JSON(TOKENS_GRANULAR) AS tokens_granular, QUERY_TAG AS query_tag, USER_ID AS user_id, FUNCTION_NAME AS function_name
    FROM SNOWFLAKE.ACCOUNT_USAGE.CORTEX_AISQL_USAGE_HISTORY WHERE USAGE_TIME >= TO_TIMESTAMP_LTZ(?, 3)`,
};
const page = (source, size) => `SELECT * FROM (${SOURCES[source]})
WHERE (time_ms > ? OR (time_ms = ? AND id > ?)) AND time_ms < ?
ORDER BY time_ms, id LIMIT ${Math.max(1, Math.floor(Number(size)) || 1000)}`;

/**
 * Read Cortex usage from SNOWFLAKE.ACCOUNT_USAGE from `since` up to `until` and queue it on `usage` (a SolvimonUsage).
 * Resolves to { cursor, rows, tracked, events, skipped } once everything is queued and flushed; pass cursor as the
 * next run's since (since is exclusive).
 *
 * Options: host (https://<account>.snowflakecomputing.com), token (a programmatic access token, or a key-pair JWT or
 * OAuth token with tokenType "KEYPAIR_JWT" / "OAUTH"), warehouse and role (default: the user's), usage, source
 * ("rest", the default: Cortex REST API calls; "aisql": AI_COMPLETE and other AI SQL functions), since (default
 * 24 hours ago), until (default now minus settleMs: ACCOUNT_USAGE views lag by up to a few hours), customer (a
 * string, or a function of the row; default the row's QUERY_TAG solvimon_customer, then usage.defaultCustomer),
 * modelMap, maxRows, pageSize, fetch.
 */
export async function backfillSnowflake({ host, token, tokenType = "PROGRAMMATIC_ACCESS_TOKEN", warehouse, role, usage,
  source = "rest", since, until, customer, modelMap = {}, settleMs = 3 * 60 * 60 * 1000, maxRows = Infinity,
  pageSize = 1000, fetch: fetchImpl = globalThis.fetch } = {}) {
  if (!host || !token) throw new Error("backfillSnowflake: host and token are required");
  if (!usage?.trackGeneration) throw new Error("backfillSnowflake: usage must be a SolvimonUsage");
  if (!SOURCES[source]) throw new Error(`backfillSnowflake: source must be "rest" or "aisql"`);
  const base = `${String(host).replace(/\/+$/, "")}/api/v2/statements`;
  const headers = { authorization: `Bearer ${token}`, "x-snowflake-authorization-token-type": tokenType,
    "content-type": "application/json", accept: "application/json", "user-agent": "solvimon-llm-metering" };
  const call = async (url, init = {}) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url, { ...init, headers });
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 4) throw new Error(`Snowflake SQL API: HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Snowflake SQL API: HTTP ${res.status} ${String(body.message ?? JSON.stringify(body)).slice(0, 300)}`);
      return { status: res.status, body };
    }
  };
  const query = async (binds) => {
    const bindings = Object.fromEntries(binds.map(([type, value], i) => [String(i + 1), { type, value: String(value) }]));
    let { status, body } = await call(base, { method: "POST", body: JSON.stringify({ statement: page(source, pageSize), timeout: 600,
      bindings, ...(warehouse ? { warehouse } : {}), ...(role ? { role } : {}) }) });
    for (let i = 0; status === 202; i++) { // still running: poll its handle
      if (i > 120) throw new Error("Snowflake SQL API: statement still running after 10 minutes");
      await new Promise((r) => setTimeout(r, 5000));
      ({ status, body } = await call(`${base}/${body.statementHandle}`));
    }
    const cols = (body.resultSetMetaData?.rowType ?? []).map((c) => c.name.toLowerCase());
    const data = [...(body.data ?? [])];
    const parts = body.resultSetMetaData?.partitionInfo?.length ?? 1;
    for (let p = 1; p < parts; p++) data.push(...((await call(`${base}/${body.statementHandle}?partition=${p}`)).body.data ?? []));
    return data.map((r) => ({ ...Object.fromEntries(cols.map((c, i) => [c, r[i]])), source }));
  };

  const ms = (d) => new Date(d).getTime();
  let after = { ms: ms(since ?? Date.now() - 24 * 3600 * 1000), id: "\uffff" }; // since is exclusive
  const untilMs = ms(until ?? Date.now() - settleMs);
  const stats = { cursor: new Date(after.ms).toISOString(), rows: 0, tracked: 0, events: 0,
    skipped: { noCustomer: 0, noTokens: 0, unmapped: 0 } };
  while (stats.rows < maxRows && after.ms < untilMs) {
    const rows = await query([["FIXED", after.ms], ["FIXED", after.ms], ["FIXED", after.ms], ["TEXT", after.id],
      ["FIXED", untilMs]]);
    for (const row of rows) {
      if (stats.rows >= maxRows) break;
      stats.rows++;
      const out = snowflakeRowToGeneration(row, modelMap);
      if (out.skip) stats.skipped.noTokens++;
      else if (!out.generation) { stats.skipped.unmapped++; usage.onError(new Error(`snowflake ${source} ${row.id}: ${out.warning}`)); }
      else {
        const c = (typeof customer === "function" ? customer(row) : customer) ?? customerOfTag(row.query_tag) ?? usage.defaultCustomer;
        if (c === undefined || c === null || c === "") stats.skipped.noCustomer++;
        else {
          stats.events += usage.trackGeneration(out.generation, { customer: c, response: row });
          stats.tracked++;
        }
      }
      after = { ms: num(row.time_ms), id: row.id };
      stats.cursor = new Date(after.ms).toISOString();
    }
    if (rows.length < pageSize) break;
  }
  await usage.flush();
  return stats;
}
