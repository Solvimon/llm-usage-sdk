// Turn a response into Solvimon llm_token_usage events. Pure functions, no I/O.
// For OpenRouter the rules are the Broadcast relay's (Solvimon/openrouter-broadcast-relay, src/map.js), so
// both paths produce identical events and references.
import MODELS from "./models.json" with { type: "json" };
import { allocateCost, costValue } from "./cost.js";
import { toGeneration } from "./providers.js";

export { resolveModel, splitUsage, generationCost, PROVIDERS } from "./providers.js";

const TIERS = { default: "Standard", auto: "Standard", standard: "Standard", unspecified: "Standard", on_demand: "Standard",
  flex: "Flex", priority: "Priority", batch: "Batch" };

const isoSeconds = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z"); // Solvimon refuses milliseconds

/** One generation (from toGeneration) -> events. */
export function generationToEvents(g, { customer, meter = "llm_token_usage" } = {}) {
  const serviceTier = TIERS[String(g.tier || "default").toLowerCase()] || "Standard";
  const costs = allocateCost(g.types, g.cost);
  const timestamp = isoSeconds(g.created && !isNaN(g.created) ? g.created : new Date());
  // Without an id from the provider, retries of this batch are still safe; a second track() of the same
  // response is not.
  const ref = g.reference || `local-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const events = [];
  for (const [type, count] of Object.entries(g.types)) {
    if (!count) continue;
    events.push({
      meter_reference: meter,
      customer_reference: String(customer),
      reference: `${ref}-${type.toLowerCase().replace(/ /g, "-")}`, // Solvimon drops references it has seen
      timestamp,
      meter_properties: [
        { reference: "llm_provider", value: g.provider },
        { reference: "llm_model", value: g.model },
        { reference: "llm_service_tier", value: serviceTier },
        { reference: "llm_token_type", value: type },
        { reference: "llm_prompt_tokens", value: String(g.promptTokens) },
      ],
      meter_values: [
        { reference: "llm_tokens", number: String(count) },
        ...(costs ? [costValue(costs[type])] : []), // only OpenRouter reports cost
      ],
    });
  }
  return events;
}

/**
 * One response -> { events, warning }. Never throws.
 * api: "openrouter" (default), "openai", "openai-responses", "anthropic", "gemini", "mistral" or "bedrock".
 * customer: the Solvimon customer reference. tier: the request's service tier. provider / model: see toGeneration.
 */
export function responseToEvents(response, { customer, tier, api = "openrouter", provider, model, models = MODELS, meter,
  gateway, databricks, snowflake, requested, reference } = {}) {
  if (!customer) return { events: [], warning: "no customer: pass user on the request or set customer/defaultCustomer" };
  let out;
  try {
    out = toGeneration(api, response, { tier, provider, model, gateway, databricks, snowflake, requested, reference }, models);
  } catch (e) {
    return { events: [], warning: `could not read the response: ${e.message}` };
  }
  if (!out.generation) return { events: [], warning: out.warning };
  const g = out.generation;
  const events = generationToEvents(g, { customer, meter });
  const unknown = g.known ? undefined : `model ${g.model} is not on the ${g.provider} card in this SDK version: sent, and Solvimon refuses it if its meter does not list the model either`;
  return { events, warning: [unknown, g.note].filter(Boolean).join("; ") || undefined };
}
