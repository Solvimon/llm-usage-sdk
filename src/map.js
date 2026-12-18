// Turn an OpenRouter Broadcast trace (OTLP JSON) into Solvimon llm_token_usage events.
// Pure functions, no I/O: the worker and the tests both use this file.
import MODELS from "./models.json" with { type: "json" };
import { allocateCost, costValue } from "./cost.js";

// OpenRouter author slug -> llm_provider value on the managed rate cards.
export const PROVIDERS = {
  anthropic: "anthropic", openai: "openai", google: "google", "x-ai": "xai", xai: "xai",
  mistralai: "mistral", mistral: "mistral", deepseek: "deepseek", qwen: "alibaba", alibaba: "alibaba",
  "z-ai": "zai", zai: "zai", moonshotai: "moonshot", moonshot: "moonshot", minimax: "minimax",
  cohere: "cohere", meta: "meta", "meta-llama": "meta", amazon: "amazon", "bytedance-seed": "bytedance",
  bytedance: "bytedance", xiaomi: "xiaomi", inception: "inception", perplexity: "perplexity",
  ai21: "ai21", cognition: "cognition", upstage: "upstage",
};

const TIERS = { default: "Standard", standard: "Standard", flex: "Flex", priority: "Priority", batch: "Batch" };

// Where OpenRouter may put a field. Its docs show two naming schemes (gen_ai.usage.prompt_tokens in the
// webhook example, gen_ai.usage.input_tokens.* on the OTel page), so every field has a list of candidates.
const GEN = ["span.metadata.openrouter_generation.", "trace.metadata.openrouter_generation."];
const ALLOC = ["span.metadata.openrouter_cost_allocation.", "trace.metadata.openrouter_cost_allocation."];
const FIELDS = {
  model: ["gen_ai.response.model", ...GEN.map((p) => p + "model"), "gen_ai.request.model"],
  requestedModel: ["gen_ai.request.model"],
  // Seen in a real Broadcast trace (2026-12-18): user.id, trace.metadata.openrouter.user_id, .api_key_name.
  user: ["user.id", "trace.metadata.openrouter.user_id", ...GEN.map((p) => p + "user")],
  apiKeyLabel: ["trace.metadata.openrouter.api_key_name", ...GEN.flatMap((p) => [p + "api_key.label", p + "api_key_label"])],
  tier: [...ALLOC.map((p) => p + "billed_service_tier"), ...GEN.flatMap((p) => [p + "billed_service_tier", p + "service_tier"])],
  estimated: GEN.map((p) => p + "usage_is_estimated"),
  // Generation cost in USD (seen in a real trace: gen_ai.usage.total_cost / input_cost / output_cost).
  costTotal: ["gen_ai.usage.total_cost", ...ALLOC.map((p) => p + "total_cost")],
  costPrompt: ["gen_ai.usage.input_cost"],
  costCompletion: ["gen_ai.usage.output_cost"],
  // Token counts: the cost allocation block first (already split by kind), then gen_ai.usage.*.
  inputNonCache: ALLOC.map((p) => p + "non_cache_input_tokens"),
  input: [...ALLOC.map((p) => p + "input_tokens"), "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens"],
  cacheRead: [...ALLOC.map((p) => p + "cache_read_input_tokens"), "gen_ai.usage.input_tokens.cache_read",
    "gen_ai.usage.cache_read_input_tokens", "gen_ai.usage.input_tokens.cached"],
  cacheWrite: [...ALLOC.map((p) => p + "cache_write_input_tokens"), "gen_ai.usage.input_tokens.cache_write",
    "gen_ai.usage.cache_creation_input_tokens"],
  cacheWrite1h: ["gen_ai.usage.input_tokens.cache_write_1h", ...GEN.map((p) => p + "cache_creation.ephemeral_1h_input_tokens")],
  output: [...ALLOC.map((p) => p + "output_tokens"), "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens"],
  reasoning: [...ALLOC.map((p) => p + "reasoning_tokens"), "gen_ai.usage.output_tokens.reasoning",
    "gen_ai.usage.reasoning_tokens"],
};

function value(v) {
  if (!v || typeof v !== "object") return undefined;
  if ("stringValue" in v) return v.stringValue;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("boolValue" in v) return v.boolValue;
  return undefined;
}

function attrs(span) {
  const out = {};
  for (const a of span.attributes || []) out[a.key] = value(a.value);
  return out;
}

function pick(a, field) {
  for (const k of FIELDS[field]) if (a[k] !== undefined && a[k] !== "") return a[k];
  return undefined;
}

const hasUsage = (a) => pick(a, "input") !== undefined || pick(a, "output") !== undefined;

// One generation per trace: the root span carries the totals, provider-attempt spans do not.
export function generations(otlp) {
  const byTrace = new Map();
  for (const rs of otlp.resourceSpans || []) {
    for (const ss of rs.scopeSpans || []) {
      for (const span of ss.spans || []) {
        const a = attrs(span);
        if (!hasUsage(a)) continue;
        const score = (span.parentSpanId ? 0 : 2) + (Object.keys(a).some((k) => k.startsWith("trace.metadata.")) ? 1 : 0);
        const prev = byTrace.get(span.traceId);
        if (!prev || score > prev.score) byTrace.set(span.traceId, { span, a, score });
      }
    }
  }
  return [...byTrace.values()].map(({ span, a }) => ({ span, a }));
}

// "anthropic/claude-opus-5.5:thinking" -> { provider: "anthropic", model: "claude-opus-5-5" }, using the
// model names on the rate cards. Unknown models come back with known: false.
export function resolveModel(slug, models = MODELS) {
  const [author, ...rest] = String(slug || "").split("/");
  const name = rest.join("/").split(":")[0];
  const provider = PROVIDERS[author?.toLowerCase()];
  if (!provider || !name) return { provider, model: name, known: false };
  const norm = (s) => s.toLowerCase().replace(/[._]/g, "-");
  const cards = models[provider] || [];
  const exact = cards.find((m) => m === name) || cards.find((m) => norm(m) === norm(name));
  // A dated or suffixed variant (claude-opus-5-5-20261101) falls back to the longest card name it starts with.
  const prefix = exact || cards.filter((m) => norm(name).startsWith(norm(m) + "-")).sort((x, y) => y.length - x.length)[0];
  return { provider, model: prefix || name, known: Boolean(prefix) };
}

const n = (x) => (Number.isFinite(Number(x)) ? Math.max(0, Math.round(Number(x))) : 0);

// Split a generation's tokens into the rate card's token types. Totals from OpenRouter include their
// breakdowns (input includes cached and cache writes, output includes reasoning), so the parts are
// subtracted to avoid charging a token twice.
export function tokenTypes(a) {
  const cacheRead = n(pick(a, "cacheRead"));
  const cacheWrite = n(pick(a, "cacheWrite"));
  const cacheWrite1h = Math.min(n(pick(a, "cacheWrite1h")), cacheWrite);
  const nonCache = pick(a, "inputNonCache");
  const input = nonCache !== undefined ? n(nonCache) : Math.max(0, n(pick(a, "input")) - cacheRead - cacheWrite);
  const reasoning = n(pick(a, "reasoning"));
  const output = Math.max(0, n(pick(a, "output")) - reasoning);
  const promptTokens = input + cacheRead + cacheWrite;
  const types = {
    Input: input, "Cached Input": cacheRead, "Cache Write": cacheWrite - cacheWrite1h,
    "Cache Write 1h": cacheWrite1h, Output: output, Reasoning: reasoning,
  };
  return { types, promptTokens };
}

// customers: optional { "<api key label>": "<customer reference>" }; fallback: a default reference.
export function toEvents(otlp, { customers = {}, defaultCustomer, models = MODELS, meter = "llm_token_usage" } = {}) {
  const events = [];
  const skipped = [];
  for (const { span, a } of generations(otlp)) {
    // The OpenRouter generation id (gen-…) is also what the SDK sees in the API response, so both
    // paths build the same reference and Solvimon drops the second copy. Older traces: trace/span ids.
    const genId = a["gen_ai.response.id"];
    const id = genId ? String(genId).split(":")[0] : `${span.traceId}-${span.spanId}`;
    const slug = pick(a, "model");
    const { provider, model, known } = resolveModel(slug, models);
    const customer = pick(a, "user") || customers[pick(a, "apiKeyLabel")] || defaultCustomer;
    if (!customer) { skipped.push({ id, reason: "no customer: set the request's user field or map the API key" }); continue; }
    if (!provider) { skipped.push({ id, reason: `provider of ${slug} is not on the managed rate cards` }); continue; }
    if (!known) skipped.push({ id, reason: `model ${model} is not on the ${provider} card yet: sent anyway`, warn: true });
    const tier = TIERS[String(pick(a, "tier") || "default").toLowerCase()] || "Standard";
    const { types, promptTokens } = tokenTypes(a);
    const costs = allocateCost(types, { total: pick(a, "costTotal"), prompt: pick(a, "costPrompt"), completion: pick(a, "costCompletion") });
    const timestamp = new Date(Number(BigInt(span.endTimeUnixNano || span.startTimeUnixNano || Date.now() * 1e6) / 1000000n)).toISOString().replace(/\.\d{3}Z$/, "Z"); // Solvimon refuses milliseconds
    for (const [type, count] of Object.entries(types)) {
      if (!count) continue;
      events.push({
        meter_reference: meter,
        customer_reference: String(customer),
        reference: `or-${id}-${type.toLowerCase().replace(/ /g, "-")}`,
        timestamp,
        meter_properties: [
          { reference: "llm_provider", value: provider },
          { reference: "llm_model", value: model },
          { reference: "llm_service_tier", value: tier },
          { reference: "llm_token_type", value: type },
          { reference: "llm_prompt_tokens", value: String(promptTokens) },
        ],
        meter_values: [
          { reference: "llm_tokens", number: String(count) },
          ...(costs ? [costValue(costs[type])] : []), // omitted when OpenRouter sent no cost
        ],
      });
    }
  }
  return { events, skipped };
}
