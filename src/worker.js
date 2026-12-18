// Cloudflare Worker: receives OpenRouter Broadcast webhooks and ingests LLM token usage into Solvimon.
//
// Secrets / vars (wrangler.toml [vars] or `wrangler secret put`):
//   SOLVIMON_API_KEY   Solvimon API key with METER_DATA.INGEST
//   RELAY_TOKEN        shared secret; set the same value in OpenRouter as header Authorization: Bearer <token>
//   SOLVIMON_API       default https://test.api.solvimon.com/v1 (use https://api.solvimon.com/v1 for live)
//   CUSTOMERS          optional JSON {"<OpenRouter API key label>": "<Solvimon customer reference>"}
//   DEFAULT_CUSTOMER   optional customer reference when a request has neither a user nor a mapped key
//   DEBUG              "1" logs every raw payload (use while confirming OpenRouter's field names)
import { toEvents } from "./map.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function ingest(events, env, fetchImpl = fetch) {
  const base = env.SOLVIMON_API || "https://test.api.solvimon.com/v1";
  const results = [];
  // ingest-list takes up to a few hundred events; a trace gives at most six, so one call per payload.
  for (let i = 0; i < events.length; i += 500) {
    const chunk = events.slice(i, i + 500);
    const res = await fetchImpl(`${base}/events/ingest-list`, {
      method: "POST",
      headers: { "X-API-KEY": env.SOLVIMON_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ meter_datas: chunk }),
    });
    const text = await res.text();
    results.push({ status: res.status, body: text.slice(0, 2000) });
    if (!res.ok) throw Object.assign(new Error(`Solvimon ${res.status}: ${text.slice(0, 500)}`), { results });
  }
  return results;
}

export async function handle(request, env, fetchImpl = fetch) {
  if (request.method === "GET") return json({ ok: true, service: "openrouter-solvimon-relay" });
  if (request.method !== "POST" && request.method !== "PUT") return json({ error: "method not allowed" }, 405);
  // Fail closed: until RELAY_TOKEN is set, every webhook call is refused.
  if (!env.RELAY_TOKEN) return json({ error: "relay not configured: RELAY_TOKEN missing" }, 503);
  if (request.headers.get("authorization") !== `Bearer ${env.RELAY_TOKEN}`) {
    return json({ error: "unauthorized" }, 401);
  }
  let otlp;
  try {
    const text = await request.text();
    otlp = text ? JSON.parse(text) : {};
  } catch {
    return json({ error: "body is not JSON" }, 400);
  }
  // OpenRouter's "Test connection" sends an empty OTLP payload with this header.
  if (request.headers.get("x-test-connection") === "true") return json({ ok: true, test: true });
  if (env.DEBUG === "1") console.log("payload", JSON.stringify(otlp));

  let customers = {};
  try { customers = env.CUSTOMERS ? JSON.parse(env.CUSTOMERS) : {}; } catch { console.error("CUSTOMERS is not valid JSON"); }
  const { events, skipped } = toEvents(otlp, { customers, defaultCustomer: env.DEFAULT_CUSTOMER });
  for (const s of skipped) console[s.warn ? "warn" : "error"](s.id, s.reason);
  if (!events.length) return json({ ok: true, events: 0, skipped });

  try {
    await ingest(events, env, fetchImpl);
  } catch (e) {
    console.error(e.message);
    // A 5xx tells OpenRouter (and the logs) the delivery failed. Each event's reference is fixed per trace,
    // span and token type, and Solvimon is idempotent on reference, so a redelivery does not double count.
    return json({ error: e.message, events: events.length }, 502);
  }
  return json({ ok: true, events: events.length, skipped });
}

export default { fetch: (request, env) => handle(request, env) };
