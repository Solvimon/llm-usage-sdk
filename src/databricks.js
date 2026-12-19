// Databricks Model Serving: live tracking reads the response's x-request-id, the backfill reads
// system.serving.endpoint_usage through a SQL warehouse. Both name a call's events after that request id
// (dbx-<request id>-<token type>), and Solvimon keeps the first event it gets with a reference, so a call
// tracked live and read back from the table is billed once.
import { toGeneration, databricksSlug } from "./providers.js";
import { CUSTOMER_KEY } from "./cloudflare.js";

/** The usage_context key the wrapper sets to the endpoint name, for when served_entities can't name it. */
export const DATABRICKS_ENDPOINT_KEY = "solvimon_endpoint";

const parseCtx = (v) => {
  if (!v) return {};
  if (typeof v === "object") return { ...v };
  try { const o = JSON.parse(v); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; }
};

/** The customer a usage row names in its usage_context (solvimon_customer), or undefined. */
export function customerOfRow(row) {
  return parseCtx(row?.usage_context)[CUSTOMER_KEY];
}

/**
 * One system.serving.endpoint_usage row -> { generation } (named dbx-<request id>), { skip }, or { warning }.
 * The endpoint comes from served_entities (endpoint_name, entity_name), else the request's usage_context,
 * else `endpoints` (served_entity_id or endpoint name -> endpoint name or "maker/model").
 * The table only has input and output counts: cached input is billed as Input and reasoning as Output.
 */
export function rowToGeneration(row, endpoints = {}) {
  const id = row?.databricks_request_id;
  if (!id) return { warning: "usage row has no databricks_request_id" };
  if (row.status_code !== undefined && Number(row.status_code) !== 200) return { skip: "failed" };
  const input = Number(row.input_token_count) || 0;
  const output = Number(row.output_token_count) || 0;
  if (!input && !output) return { skip: "no tokens" };
  const ctxEndpoint = parseCtx(row.usage_context)[DATABRICKS_ENDPOINT_KEY];
  const named = endpoints[row.served_entity_id] ?? endpoints[row.endpoint_name] ?? endpoints[ctxEndpoint];
  const endpoint = row.endpoint_name ?? ctxEndpoint ?? (named && !named.includes("/") ? named : undefined);
  const explicit = named?.includes("/") ? named : undefined;
  const requested = endpoint && databricksSlug(endpoint) ? endpoint : row.entity_name ?? endpoint;
  if (!explicit && !requested) {
    return { warning: `can't tell the endpoint of served entity ${row.served_entity_id}: pass endpoints: { "${row.served_entity_id}": "<endpoint or maker/model>" }` };
  }
  const out = toGeneration("openai", { id, usage: { prompt_tokens: input, completion_tokens: output } },
    { databricks: {}, requested, model: explicit, reference: `dbx-${id}` });
  if (out.generation) {
    const t = row.request_time_ms !== undefined ? new Date(Number(row.request_time_ms)) : new Date(row.request_time);
    if (!isNaN(t)) out.generation.created = t;
  }
  return out;
}

const SQL = `SELECT u.databricks_request_id, unix_millis(u.request_time) AS request_time_ms, u.status_code,
  u.input_token_count, u.output_token_count, to_json(u.usage_context) AS usage_context, u.served_entity_id,
  e.endpoint_name, e.entity_name
FROM system.serving.endpoint_usage u
LEFT JOIN (SELECT served_entity_id, max_by(endpoint_name, change_time) AS endpoint_name,
    max_by(entity_name, change_time) AS entity_name
  FROM system.serving.served_entities GROUP BY served_entity_id) e ON u.served_entity_id = e.served_entity_id
WHERE u.status_code = 200
  AND u.request_time >= timestamp_millis(:after_ms)
  AND (unix_millis(u.request_time) > :after_ms OR (unix_millis(u.request_time) = :after_ms AND u.databricks_request_id > :after_id))
  AND unix_millis(u.request_time) < :until_ms
ORDER BY unix_millis(u.request_time), u.databricks_request_id
LIMIT :page`;

/**
 * Read system.serving.endpoint_usage from `since` up to `until` and queue the usage of every successful call
 * on `usage` (a SolvimonUsage). Calls already tracked live are not billed again: both use the request id.
 * Resolves to { cursor, rows, tracked, events, skipped } once everything is queued and flushed; pass cursor as
 * the next run's since (since is exclusive).
 *
 * Options: host (the workspace URL), token (a token with the sql scope that can read system.serving),
 * warehouseId (a SQL warehouse), usage, since (Date or ISO time, default 24 hours ago), until (default now
 * minus settleMs: rows land in the table some time after the call), customer (a string, or a function of the
 * row; default the row's usage_context solvimon_customer, then usage.defaultCustomer), endpoints (see
 * rowToGeneration), maxRows, fetch.
 */
export async function backfillDatabricks({ host, token, warehouseId, usage, since, until, customer, endpoints = {},
  settleMs = 60 * 60 * 1000, maxRows = Infinity, pageSize = 1000, fetch: fetchImpl = globalThis.fetch } = {}) {
  if (!host || !token || !warehouseId) throw new Error("backfillDatabricks: host, token and warehouseId are required");
  if (!usage?.trackGeneration) throw new Error("backfillDatabricks: usage must be a SolvimonUsage");
  const base = `${String(host).replace(/\/+$/, "")}/api/2.0/sql/statements`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "solvimon-llm-metering" };
  const call = async (url, init = {}) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url, { ...init, headers });
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 4) throw new Error(`Databricks SQL: HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Databricks SQL: HTTP ${res.status} ${String(body.message ?? JSON.stringify(body)).slice(0, 300)}`);
      return body;
    }
  };
  // Run one statement and return its rows as objects; waits for a warehouse that is starting.
  const query = async (parameters) => {
    let st = await call(base, { method: "POST", body: JSON.stringify({ warehouse_id: warehouseId, statement: SQL,
      parameters, wait_timeout: "50s", on_wait_timeout: "CONTINUE", disposition: "INLINE", format: "JSON_ARRAY" }) });
    for (let i = 0; ["PENDING", "RUNNING"].includes(st.status?.state); i++) {
      if (i > 120) throw new Error("Databricks SQL: statement still running after 10 minutes");
      await new Promise((r) => setTimeout(r, 5000));
      st = await call(`${base}/${st.statement_id}`);
    }
    if (st.status?.state !== "SUCCEEDED") throw new Error(`Databricks SQL: ${st.status?.state} ${st.status?.error?.message ?? ""}`.trim());
    const cols = (st.manifest?.schema?.columns ?? []).map((c) => c.name);
    const data = [...(st.result?.data_array ?? [])];
    for (let next = st.result?.next_chunk_index; next !== undefined && next !== null;) {
      const chunk = await call(`${base}/${st.statement_id}/result/chunks/${next}`);
      data.push(...(chunk.data_array ?? []));
      next = chunk.next_chunk_index;
    }
    return data.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
  };

  const ms = (d) => new Date(d).getTime();
  let after = { ms: ms(since ?? Date.now() - 24 * 3600 * 1000), id: "\uffff" }; // since is exclusive
  const untilMs = ms(until ?? Date.now() - settleMs);
  const stats = { cursor: new Date(after.ms).toISOString(), rows: 0, tracked: 0, events: 0,
    skipped: { noCustomer: 0, noTokens: 0, unmapped: 0 } };
  while (stats.rows < maxRows && after.ms < untilMs) {
    const rows = await query([
      { name: "after_ms", value: String(after.ms), type: "BIGINT" }, { name: "after_id", value: after.id, type: "STRING" },
      { name: "until_ms", value: String(untilMs), type: "BIGINT" }, { name: "page", value: String(pageSize), type: "INT" },
    ]);
    for (const row of rows) {
      if (stats.rows >= maxRows) break;
      stats.rows++;
      const out = rowToGeneration(row, endpoints);
      if (out.skip) stats.skipped.noTokens++;
      else if (!out.generation) { stats.skipped.unmapped++; usage.onError(new Error(`databricks request ${row.databricks_request_id}: ${out.warning}`)); }
      else {
        const c = (typeof customer === "function" ? customer(row) : customer) ?? customerOfRow(row) ?? usage.defaultCustomer;
        if (c === undefined || c === null || c === "") stats.skipped.noCustomer++;
        else {
          stats.events += usage.trackGeneration(out.generation, { customer: c, response: row });
          stats.tracked++;
        }
      }
      after = { ms: Number(row.request_time_ms), id: row.databricks_request_id };
      stats.cursor = new Date(after.ms).toISOString();
    }
    if (rows.length < pageSize) break;
  }
  await usage.flush();
  return stats;
}
