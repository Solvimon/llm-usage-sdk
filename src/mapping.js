// Turn an OpenRouter chat completion response into Solvimon llm_token_usage events.
// Pure functions, no I/O. Same rules as the Broadcast relay (Solvimon/openrouter-broadcast-relay, src/map.js), so both paths
// produce identical events and references.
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

const TIERS = { default: "Standard", auto: "Standard", standard: "Standard", flex: "Flex", priority: "Priority", batch: "Batch" };

// "anthropic/claude-opus-5.5:thinking" -> { provider: "anthropic", model: "claude-opus-5-5", known: true }
export function resolveModel(slug, models = MODELS) {
  const [author, ...rest] = String(slug || "").split("/");
  const name = rest.join("/").split(":")[0];
  const provider = PROVIDERS[author?.toLowerCase()];
  if (!provider || !name) return { provider, model: name, known: false };
  const norm = (s) => s.toLowerCase().replace(/[._]/g, "-");
  const cards = models[provider] || [];
  const exact = cards.find((m) => m === name) || cards.find((m) => norm(m) === norm(name));
  const prefix = exact || cards.filter((m) => norm(name).startsWith(norm(m) + "-")).sort((x, y) => y.length - x.length)[0];
  return { provider, model: prefix || name, known: Boolean(prefix) };
}

const n = (x) => (Number.isFinite(Number(x)) ? Math.max(0, Math.round(Number(x))) : 0);

// OpenRouter's usage block: prompt_tokens includes cached reads and cache writes, completion_tokens
// includes reasoning. The parts are subtracted so no token is charged twice.
export function splitUsage(usage = {}) {
  const pd = usage.prompt_tokens_details || {};
  const cd = usage.completion_tokens_details || {};
  const cacheRead = n(pd.cached_tokens);
  const cacheWrite = n(pd.cache_write_tokens);
  const cacheWrite1h = Math.min(n(pd.cache_write_1h_tokens ?? pd.cache_creation?.ephemeral_1h_input_tokens), cacheWrite);
  const input = Math.max(0, n(usage.prompt_tokens) - cacheRead - cacheWrite);
  const reasoning = n(cd.reasoning_tokens);
  const output = Math.max(0, n(usage.completion_tokens) - reasoning);
  return {
    types: {
      Input: input, "Cached Input": cacheRead, "Cache Write": cacheWrite - cacheWrite1h,
      "Cache Write 1h": cacheWrite1h, Output: output, Reasoning: reasoning,
    },
    promptTokens: input + cacheRead + cacheWrite,
  };
}

const isoSeconds = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z"); // Solvimon refuses milliseconds

/**
 * One response -> events. Returns { events, warning } and never throws.
 * customer: the Solvimon customer reference. tier: the request's service_tier, if any.
 */
const money = (x) => (x === undefined || x === null || x === "" || !Number.isFinite(Number(x)) ? undefined : Number(x));

/**
 * The generation's full cost in USD, for allocateCost: { total, prompt, completion }.
 * usage.cost is what OpenRouter charged. With BYOK (usage.is_byok) that is only OpenRouter's fee, and the
 * provider bills the customer's own key separately: cost_details.upstream_inference_cost. Then the full cost
 * is the fee plus that upstream bill. Without BYOK, upstream_inference_cost is part of usage.cost and is not added.
 * The upstream prompt/completion split is kept as the ratio for dividing the total.
 */
export function generationCost(usage = {}) {
  const cd = usage.cost_details || {};
  const fee = money(usage.cost);
  const upstream = money(cd.upstream_inference_cost);
  const byok = usage.is_byok === true && upstream !== undefined;
  const total = byok ? (fee ?? 0) + upstream : fee;
  if (total === undefined) return {};
  const up = money(cd.upstream_inference_prompt_cost), uc = money(cd.upstream_inference_completions_cost);
  const base = (up ?? NaN) + (uc ?? NaN);
  if (!(base > 0)) return { total };
  const prompt = (total * up) / base;
  return { total, prompt, completion: total - prompt };
}

export function responseToEvents(response, { customer, tier, models = MODELS, meter = "llm_token_usage" } = {}) {
  if (!response?.usage) return { events: [], warning: "response has no usage block" };
  if (!customer) return { events: [], warning: "no customer: pass user on the request or set customer/defaultCustomer" };
  const { provider, model, known } = resolveModel(response.model, models);
  if (!provider) return { events: [], warning: `provider of ${response.model} is not on the managed rate cards` };
  const serviceTier = TIERS[String(response.service_tier || tier || "default").toLowerCase()] || "Standard";
  const { types, promptTokens } = splitUsage(response.usage);
  const costs = allocateCost(types, generationCost(response.usage));
  const timestamp = isoSeconds(response.created ? new Date(response.created * 1000) : new Date());
  const id = String(response.id || `local-${Date.now()}-${Math.random().toString(36).slice(2)}`).split(":")[0];
  const events = [];
  for (const [type, count] of Object.entries(types)) {
    if (!count) continue;
    events.push({
      meter_reference: meter,
      customer_reference: String(customer),
      reference: `or-${id}-${type.toLowerCase().replace(/ /g, "-")}`, // same as the relay: Solvimon drops repeats
      timestamp,
      meter_properties: [
        { reference: "llm_provider", value: provider },
        { reference: "llm_model", value: model },
        { reference: "llm_service_tier", value: serviceTier },
        { reference: "llm_token_type", value: type },
        { reference: "llm_prompt_tokens", value: String(promptTokens) },
      ],
      meter_values: [
        { reference: "llm_tokens", number: String(count) },
        ...(costs ? [costValue(costs[type])] : []), // omitted when OpenRouter sent no cost
      ],
    });
  }
  return { events, warning: known ? undefined : `model ${model} is not on the ${provider} card yet: sent anyway` };
}
