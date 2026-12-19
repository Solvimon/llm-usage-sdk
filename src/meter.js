// Which meter the events go to, and in what shape.
//
// "managed" (the default): Solvimon's llm_token_usage meter, which the managed LLM rate cards are built on. Its shape
// is fixed and the SDK never changes it, nor any property or value it uses.
//
// Custom: a meter of the platform's own. The SDK maps its fields to the platform's references, adds the platform's
// own properties, and (on by default) creates or extends the meter and adds new values to its lists when Solvimon
// refuses an event for one of those reasons.

/** The managed meter, exactly as Solvimon defines it. */
export const MANAGED = Object.freeze({
  reference: "llm_token_usage",
  managed: true,
  properties: { provider: "llm_provider", model: "llm_model", serviceTier: "llm_service_tier", tokenType: "llm_token_type", promptTokens: "llm_prompt_tokens" },
  values: { tokens: "llm_tokens", cost: "llm_cost" },
});

// A custom meter's references unless the platform names its own. Never the llm_* ones: properties and values are
// shared by every meter on the platform, so changing llm_model would change the managed meter.
const CUSTOM = {
  properties: { provider: "provider", model: "model", serviceTier: "service_tier", tokenType: "token_type", promptTokens: "prompt_tokens" },
  values: { tokens: "tokens", cost: "cost" },
};

/** The type a field gets when the SDK creates it. Extra properties are STRING. */
export const FIELD_TYPES = { provider: "ENUM", model: "ENUM", serviceTier: "ENUM", tokenType: "ENUM", promptTokens: "NUMBER", tokens: "NUMBER", cost: "AMOUNT" };

/** References the SDK never creates, changes or extends. */
export const PROTECTED = new Set([MANAGED.reference, ...Object.values(MANAGED.properties), ...Object.values(MANAGED.values)]);

/**
 * meter: undefined or "managed" for the managed meter; a reference ("ai_usage") or
 * { reference, properties, values, extraProperties, setup, autoEnum } for a custom one.
 */
export function resolveMeter(meter) {
  if (meter === undefined || meter === null || meter === "managed") return MANAGED;
  const o = typeof meter === "string" ? { reference: meter } : meter;
  if (!o?.reference) throw new Error('meter: pass "managed", or a custom meter as a reference or { reference }');
  if (o.reference === MANAGED.reference) {
    throw new Error(`meter: ${MANAGED.reference} is the managed meter, which the SDK cannot change: pass meter: "managed"`);
  }
  for (const key of Object.keys(o.properties || {})) if (!(key in CUSTOM.properties)) throw new Error(`meter.properties: unknown field ${key}`);
  for (const key of Object.keys(o.values || {})) if (!(key in CUSTOM.values)) throw new Error(`meter.values: unknown field ${key}`);
  if (o.values?.tokens === false) throw new Error("meter.values.tokens: the token count can't be left out");
  return {
    reference: o.reference,
    managed: false,
    properties: { ...CUSTOM.properties, ...o.properties },
    values: { ...CUSTOM.values, ...o.values },
    extraProperties: o.extraProperties,
    setup: o.setup ?? true,
    autoEnum: o.autoEnum ?? true,
  };
}

const FIELD_OF = Object.fromEntries([
  ...Object.entries(MANAGED.properties).map(([f, r]) => [r, f]),
  ...Object.entries(MANAGED.values).map(([f, r]) => [r, f]),
]);

/** The SDK field a reference stands for on this meter (provider, model, ..., tokens, cost), or undefined. */
export function fieldOf(meter, reference) {
  for (const [f, r] of Object.entries(meter.properties)) if (r === reference) return f;
  for (const [f, r] of Object.entries(meter.values)) if (r === reference) return f;
  return undefined;
}

/**
 * Events in the managed shape (from responseToEvents) -> events for this meter. extra: the platform's own properties
 * for these events, { reference: value }.
 */
export function toMeter(events, meter, extra) {
  if (meter.managed) return events;
  const props = Object.entries(extra || {}).filter(([, v]) => v !== undefined && v !== null)
    .map(([reference, value]) => ({ reference, value: String(value) }));
  return events.map((e) => ({
    ...e,
    meter_reference: meter.reference,
    meter_properties: [
      ...e.meter_properties.flatMap((p) => {
        const to = meter.properties[FIELD_OF[p.reference]];
        return to ? [{ reference: to, value: p.value }] : [];
      }),
      ...props,
    ],
    meter_values: e.meter_values.flatMap((v) => {
      const to = meter.values[FIELD_OF[v.reference]];
      return to ? [{ ...v, reference: to }] : [];
    }),
  }));
}

/** The extra properties for one response: extraProperties as an object, or its function's answer. */
export function extraFor(meter, info) {
  const x = meter.extraProperties;
  return typeof x === "function" ? x(info) : x;
}
