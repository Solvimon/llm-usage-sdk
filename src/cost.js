// Spread one generation's cost (as reported by OpenRouter, in USD) over its token-type events.
// The Broadcast relay (Solvimon/openrouter-broadcast-relay) has an identical src/cost.js: change both together.
//
// OpenRouter reports cost per generation, sometimes split into prompt and completion, never per token
// type. So: prompt cost goes to the input-side events and completion cost to output and reasoning, each
// in proportion to tokens; without a split, the total is spread over all events. The parts always add up
// to the reported cost exactly (integer picodollars), so sums per customer, model or invoice are exact;
// the amount on one token type is an estimate.

export const COST_VALUE = "llm_cost";
export const COST_CURRENCY = "USD";

const PROMPT = ["Input", "Cached Input", "Cache Write", "Cache Write 1h"];
const COMPLETION = ["Output", "Reasoning"];
const SCALE = 1e12; // Solvimon keeps 12 decimals on an amount

const num = (x) => (x === undefined || x === null || x === "" || !Number.isFinite(Number(x)) ? undefined : Number(x));
const units = (x) => Math.max(0, Math.round(x * SCALE));

export function formatUnits(u) {
  const whole = Math.floor(u / SCALE);
  const frac = String(u - whole * SCALE).padStart(12, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

/**
 * types: { "Input": 123, ... } token counts. cost: { total, prompt, completion } in USD.
 * Returns { [type]: "0.000123" } for every type with tokens, or null when the total is unknown.
 */
export function allocateCost(types, cost = {}) {
  const total = num(cost.total);
  if (total === undefined) return null;
  const prompt = num(cost.prompt), completion = num(cost.completion);
  const withTokens = Object.keys(types).filter((t) => types[t] > 0);
  if (!withTokens.length) return null;

  const split = prompt !== undefined && completion !== undefined && Math.abs(prompt + completion - total) < 1e-9;
  const groups = split
    ? [[PROMPT, units(prompt)], [COMPLETION, units(completion)]]
    : [[[...PROMPT, ...COMPLETION], units(total)]];
  const out = Object.fromEntries(withTokens.map((t) => [t, 0]));
  let leftover = 0;
  for (const [names, budget] of groups) {
    const members = names.filter((t) => types[t] > 0);
    const tokens = members.reduce((s, t) => s + types[t], 0);
    if (!members.length || !tokens) { leftover += budget; continue; }
    let given = 0;
    members.forEach((t, i) => {
      const share = i === members.length - 1 ? budget - given : Math.floor((budget * types[t]) / tokens);
      out[t] += share;
      given += share;
    });
  }
  if (leftover) {
    // Cost on a side with no tokens (e.g. completion cost, zero completion tokens): give it to the biggest event.
    const biggest = withTokens.reduce((a, b) => (types[b] > types[a] ? b : a));
    out[biggest] += leftover;
  }
  return Object.fromEntries(Object.entries(out).map(([t, u]) => [t, formatUnits(u)]));
}

export const costValue = (quantity) => ({ reference: COST_VALUE, amount: { quantity, currency: COST_CURRENCY } });
