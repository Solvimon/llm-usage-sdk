// Generate realistic OpenRouter Broadcast traces with fresh trace ids and send them through the relay.
//   SOLVIMON_API_KEY=... node scripts/simulate.mjs [--count 20] [--customer openrouter-relay-test] [--provider anthropic] [--dry-run]
import { randomBytes } from "node:crypto";
import { handle } from "../src/worker.js";

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const count = Number(opt("--count", 20));
const customer = opt("--customer", "openrouter-relay-test");
const dryRun = args.includes("--dry-run");
const provider = opt("--provider");

// OpenRouter slugs of models on the cards, with typical request shapes.
const MODELS = [
  { slug: "anthropic/claude-opus-5.5", cache: true, reasoning: true },
  { slug: "anthropic/claude-sonnet-5.5", cache: true, reasoning: true },
  { slug: "anthropic/claude-haiku-5.5", cache: true },
  { slug: "openai/gpt-5.4", cache: true, reasoning: true, tiers: ["default", "flex", "priority"] },
  { slug: "openai/gpt-5.4-mini", cache: true, tiers: ["default", "flex"] },
  { slug: "google/gemini-3.5-flash", cache: true, reasoning: true },
  { slug: "x-ai/grok-4.7", reasoning: true },
  { slug: "deepseek/deepseek-v4-pro", cache: true, reasoning: true },
  { slug: "z-ai/glm-5.3" },
  { slug: "moonshotai/kimi-k3", cache: true },
  { slug: "mistralai/mistral-large-4" },
];

const POOL = provider ? MODELS.filter((m) => m.slug.startsWith(provider + "/")) : MODELS;
if (!POOL.length) throw new Error(`no models for provider ${provider}`);

const hex = (bytes) => randomBytes(bytes).toString("hex");
const rnd = (min, max) => Math.floor(min + Math.random() * (max - min));
const pickOne = (xs) => xs[Math.floor(Math.random() * xs.length)];
const int = (key, v) => ({ key, value: { intValue: String(v) } });
const str = (key, v) => ({ key, value: { stringValue: v } });

function trace(minutesAgo) {
  const m = pickOne(POOL);
  const input = rnd(800, 60000);
  const cacheRead = m.cache && Math.random() < 0.6 ? Math.floor(input * (0.3 + Math.random() * 0.6)) : 0;
  const cacheWrite = m.cache && !cacheRead && Math.random() < 0.4 ? Math.floor(input * 0.5) : 0;
  const reasoning = m.reasoning && Math.random() < 0.5 ? rnd(200, 4000) : 0;
  const output = reasoning + rnd(50, 3000);
  const end = BigInt(Date.now() - minutesAgo * 60000) * 1000000n;
  const start = end - BigInt(rnd(800, 20000)) * 1000000n;
  const attributes = [
    str("gen_ai.request.model", m.slug),
    int("gen_ai.usage.input_tokens", input),
    int("gen_ai.usage.output_tokens", output),
    str("user.id", customer),
    str("span.metadata.openrouter_generation.billed_service_tier", pickOne(m.tiers || ["default"])),
  ];
  if (cacheRead) attributes.push(int("gen_ai.usage.input_tokens.cache_read", cacheRead));
  if (cacheWrite) attributes.push(int("gen_ai.usage.input_tokens.cache_write", cacheWrite));
  if (reasoning) attributes.push(int("gen_ai.usage.output_tokens.reasoning", reasoning));
  return {
    resourceSpans: [{
      resource: { attributes: [str("service.name", "openrouter")] },
      scopeSpans: [{ spans: [{
        traceId: hex(16), spanId: hex(8), name: "chat",
        startTimeUnixNano: String(start), endTimeUnixNano: String(end), attributes,
      }] }],
    }],
  };
}

const env = { RELAY_TOKEN: "local", SOLVIMON_API_KEY: process.env.SOLVIMON_API_KEY, SOLVIMON_API: process.env.SOLVIMON_API };
const fake = async () => new Response("{}");
let events = 0, failed = 0;
const summary = {};
for (let i = 0; i < count; i++) {
  const t = trace(rnd(1, 180));
  const span = t.resourceSpans[0].scopeSpans[0].spans[0];
  const model = span.attributes[0].value.stringValue;
  const res = await handle(new Request("http://local/", { method: "POST", headers: { authorization: "Bearer local" }, body: JSON.stringify(t) }), env, dryRun ? fake : fetch);
  const out = await res.json();
  if (res.status !== 200) { failed++; console.error(model, res.status, out.error); continue; }
  events += out.events;
  summary[model] = (summary[model] || 0) + 1;
  for (const s of out.skipped || []) console.warn(model, s.reason);
}
console.log(`${count} traces, ${events} events${dryRun ? " (dry run, nothing sent)" : ""}, ${failed} failed`);
console.table(summary);
