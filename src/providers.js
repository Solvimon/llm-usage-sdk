// Turn one LLM response, from any supported API, into a "generation": the provider and model on the
// managed rate cards, token counts per token type, and an id for the event references.
// Pure functions, no I/O. python/solvimon_llm_metering/providers.py mirrors this file and runs the same
// fixtures (test/fixtures/*.json): change both together.
import MODELS from "./models.json" with { type: "json" };
import ALIASES from "./aliases.json" with { type: "json" };

// Author slug or vendor -> llm_provider value on the managed rate cards.
export const PROVIDERS = {
  anthropic: "anthropic", openai: "openai", google: "google", "x-ai": "xai", xai: "xai",
  mistralai: "mistral", mistral: "mistral", deepseek: "deepseek", qwen: "alibaba", alibaba: "alibaba",
  "z-ai": "zai", zai: "zai", moonshotai: "moonshot", moonshot: "moonshot", minimax: "minimax",
  cohere: "cohere", meta: "meta", "meta-llama": "meta", amazon: "amazon", "bytedance-seed": "bytedance",
  bytedance: "bytedance", xiaomi: "xiaomi", inception: "inception", perplexity: "perplexity",
  ai21: "ai21", cognition: "cognition", upstage: "upstage", "deepseek-ai": "deepseek", "zai-org": "zai",
};

// The APIs the SDK reads. "openrouter" keeps OpenRouter's own rules (cost, references shared with the relay).
export const APIS = ["openrouter", "openai", "openai-responses", "anthropic", "gemini", "mistral", "bedrock"];

// Hosts of OpenAI-compatible endpoints -> rate card provider. Anything else needs the `provider` option,
// or a model named "author/model".
const HOSTS = [
  [/(^|\.)openrouter\.ai$/, "openrouter"],
  [/(^|\.)openai\.com$/, "openai"], [/\.openai\.azure\.com$/, "openai"],
  [/(^|\.)x\.ai$/, "xai"], [/(^|\.)deepseek\.com$/, "deepseek"], [/(^|\.)mistral\.ai$/, "mistral"],
  [/^generativelanguage\.googleapis\.com$/, "google"], [/(^|\.)anthropic\.com$/, "anthropic"],
  [/(^|\.)aliyuncs\.com$/, "alibaba"], [/(^|\.)moonshot\.(ai|cn)$/, "moonshot"],
  [/(^|\.)z\.ai$/, "zai"], [/(^|\.)bigmodel\.cn$/, "zai"], [/(^|\.)minimaxi?\.(io|com|chat)$/, "minimax"],
  [/(^|\.)cohere\.(ai|com)$/, "cohere"], [/(^|\.)perplexity\.ai$/, "perplexity"],
];

/** The rate card provider of an OpenAI-compatible base URL, "openrouter", or undefined. */
export function providerOfBaseUrl(baseUrl) {
  let host;
  try { host = new URL(String(baseUrl)).hostname.toLowerCase(); } catch { return undefined; }
  return HOSTS.find(([re]) => re.test(host))?.[1];
}

// Cloudflare AI Gateway provider names -> rate card provider. Gateways that host other makers' models
// (workers-ai, aws-bedrock, groq, openrouter, ...) are not here: the maker comes from the model name.
const CF_PROVIDERS = {
  openai: "openai", "azure-openai": "openai", anthropic: "anthropic", "google-ai-studio": "google",
  "google-vertex-ai": "google", grok: "xai", "perplexity-ai": "perplexity", mistral: "mistral",
  deepseek: "deepseek", cohere: "cohere",
};

/**
 * A Cloudflare AI Gateway base URL -> { account, gateway, provider } (provider undefined for /compat and the
 * REST API on api.cloudflare.com, where the model names it), or undefined for any other URL.
 */
export function cloudflareGateway(baseUrl) {
  let u;
  try { u = new URL(String(baseUrl)); } catch { return undefined; }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "gateway.ai.cloudflare.com" && parts[0] === "v1" && parts.length >= 3) {
    return { account: parts[1], gateway: parts[2], provider: parts[3] && parts[3] !== "compat" ? parts[3] : undefined };
  }
  const i = parts.indexOf("accounts");
  if (host === "api.cloudflare.com" && i >= 0 && parts[i + 2] === "ai") return { account: parts[i + 1] };
  return undefined;
}

// Databricks Model Serving: workspace hosts on AWS, Azure and GCP.
const DATABRICKS_HOST = /\.(cloud\.databricks\.com|azuredatabricks\.net|gcp\.databricks\.com)$/;

/** A Databricks serving base URL ("https://<workspace>/serving-endpoints") -> { host }, or undefined. */
export function databricksWorkspace(baseUrl) {
  let u;
  try { u = new URL(String(baseUrl)); } catch { return undefined; }
  if (!DATABRICKS_HOST.test(u.hostname.toLowerCase()) || !u.pathname.includes("serving-endpoints")) return undefined;
  return { host: `${u.protocol}//${u.host}` };
}

// Model family -> rate card provider, for Databricks' endpoint and model names.
const DATABRICKS_MAKERS = [
  [/^claude-/, "anthropic"], [/^gpt-/, "openai"], [/^(gemini|gemma)-/, "google"], [/^llama-/, "meta"],
  [/^qwen/, "alibaba"], [/^(mistral|mixtral|ministral|codestral|magistral)/, "mistral"], [/^deepseek/, "deepseek"],
  [/^kimi/, "moonshot"], [/^glm-/, "zai"],
];

/**
 * A Databricks endpoint or model name -> "maker/model" for resolveModel, or undefined.
 * "databricks-gpt-5-4-nano" -> "openai/gpt-5-4-nano" (the card's gpt-5.4-nano), "system.ai.databricks-claude-haiku-5-5"
 * -> "anthropic/claude-haiku-5-5", "databricks-meta-llama-3-3-70b-instruct" -> "meta/llama-3-3-70b-instruct".
 */
export function databricksSlug(name) {
  const m = String(name || "").toLowerCase().replace(/^system\.ai\./, "").replace(/^databricks-/, "")
    .replace(/^meta-llama-/, "llama-").replace(/^qwen35-/, "qwen3.5-");
  const hit = DATABRICKS_MAKERS.find(([re]) => re.test(m));
  return hit ? `${hit[1]}/${m}` : undefined;
}

const SNOWFLAKE_HOST = /\.snowflakecomputing\.(com|cn)$/;
/** A Snowflake Cortex base URL ("https://<account>.snowflakecomputing.com/api/v2/cortex/v1") -> { host }, or undefined. */
export function snowflakeAccount(baseUrl) {
  let u;
  try { u = new URL(String(baseUrl)); } catch { return undefined; }
  if (!SNOWFLAKE_HOST.test(u.hostname.toLowerCase()) || !u.pathname.includes("/cortex")) return undefined;
  return { host: `${u.protocol}//${u.host}` };
}

/**
 * A Cortex model name -> "maker/model", or undefined. "claude-haiku-4-5" -> "anthropic/claude-haiku-4-5",
 * "claude-3-7-sonnet" -> "anthropic/claude-sonnet-3-7", "openai-gpt-4.1" -> "openai/gpt-4.1",
 * "llama3.1-8b" and "snowflake-llama-3.3-70b" -> "meta/llama-3.1-8b", "meta/llama-3.3-70b".
 */
export function snowflakeSlug(name) {
  const m = String(name || "").toLowerCase().replace(/^snowflake-(?=llama)/, "").replace(/^openai-/, "")
    .replace(/^claude-(\d+(?:-\d+)?)-(opus|sonnet|haiku)$/, "claude-$2-$1").replace(/^llama(\d)/, "llama-$1");
  if (/^o\d/.test(m)) return `openai/${m}`;
  const hit = DATABRICKS_MAKERS.find(([re]) => re.test(m));
  return hit ? `${hit[1]}/${m}` : undefined;
}

/** Token counts per type ({ input, cached, write, write1h, output, reasoning }) -> { types, promptTokens }. */
export function tokenSplit(parts) {
  const t = types(Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, n(v)])));
  return { types: t, promptTokens: promptOf(t) };
}

/**
 * A gateway provider and model name -> "maker/model" for resolveModel, or undefined.
 * ("workers-ai", "@cf/openai/gpt-oss-20b") -> "openai/gpt-oss-20b"; (undefined, "google-ai-studio/gemini-2.5-flash")
 * -> "google/gemini-2.5-flash"; ("anthropic", "claude-sonnet-5-5") -> "anthropic/claude-sonnet-5-5".
 */
export function cloudflareSlug(provider, model) {
  const m = String(model || "").replace(/^workers-ai\//, "").replace(/^@cf\//, "");
  if (!m) return undefined;
  const [head, ...rest] = m.split("/");
  const h = head.toLowerCase();
  if (rest.length) {
    if (CF_PROVIDERS[h]) return `${CF_PROVIDERS[h]}/${rest[rest.length - 1]}`; // google-vertex-ai/google/gemini-x
    if (h === "aws-bedrock") return bedrockModel(rest.join("/"));
    if (PROVIDERS[h]) return `${PROVIDERS[h]}/${rest.join("/")}`;
    return rest.length > 1 ? cloudflareSlug(undefined, rest.join("/")) : undefined; // groq/meta-llama/x, workers-ai/@cf/...
  }
  const p = String(provider || "").toLowerCase();
  if (CF_PROVIDERS[p]) return `${CF_PROVIDERS[p]}/${m}`;
  if (p === "aws-bedrock") return bedrockModel(m);
  return undefined;
}

const norm = (s) => s.toLowerCase().replace(/[._]/g, "-");

// Model names the managed meter lists that this copy of models.json doesn't know yet (learnModels): a model Solvimon
// added to the rate cards after this release. Its maker is not in the list, so it counts for every provider.
const BUNDLED = new Set(Object.values(MODELS).flat());
const LEARNED = new Set();

/** Add model names (the managed meter's llm_model list) to the ones resolveModel matches responses to. */
export function learnModels(names) {
  for (const n of names || []) if (typeof n === "string" && n && !BUNDLED.has(n)) LEARNED.add(n);
}

/**
 * "anthropic/claude-opus-5.5:thinking" -> { provider: "anthropic", model: "claude-opus-5-5", known: true }.
 * The model is matched to the card exactly, ignoring "." vs "-", or by the longest card name it starts
 * with ("claude-sonnet-5-5-20261001" -> "claude-sonnet-5-5"). A provider alias the card does not list
 * ("mistral/ministral-3b-latest") becomes the model it points to ("ministral-3b-2512").
 */
export function resolveModel(slug, models = MODELS) {
  const [author, ...rest] = String(slug || "").split("/");
  const provider = PROVIDERS[author?.toLowerCase()];
  const raw = rest.join("/").split(":")[0];
  const cards = models === MODELS && LEARNED.size ? [...(models[provider] || []), ...LEARNED] : models[provider] || [];
  const name = cards.includes(raw) ? raw : (ALIASES[provider]?.[raw] ?? ALIASES[provider]?.[raw.toLowerCase()] ?? raw);
  if (!provider || !name) return { provider, model: name, known: false };
  const exact = cards.find((m) => m === name) || cards.find((m) => norm(m) === norm(name));
  const prefix = exact || cards.filter((m) => norm(name).startsWith(norm(m) + "-")).sort((x, y) => y.length - x.length)[0];
  return { provider, model: prefix || name, known: Boolean(prefix) };
}

// Read a field that is snake_case in one SDK and camelCase in another.
const get = (o, ...keys) => {
  for (const k of keys) {
    const v = o?.[k];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
};
const n = (x) => (Number.isFinite(Number(x)) ? Math.max(0, Math.round(Number(x))) : 0);

const types = ({ input = 0, cached = 0, write = 0, write1h = 0, output = 0, reasoning = 0 }) => {
  write1h = Math.min(write1h, write);
  return {
    Input: Math.max(0, input), "Cached Input": cached, "Cache Write": write - write1h, "Cache Write 1h": write1h,
    Output: Math.max(0, output), Reasoning: reasoning,
  };
};
const promptOf = (t) => t.Input + t["Cached Input"] + t["Cache Write"] + t["Cache Write 1h"];

/**
 * Whether prompt_tokens leaves out the cached tokens. OpenAI counts them in prompt_tokens, but some
 * OpenAI-compatible endpoints don't: Claude on Snowflake Cortex reports prompt_tokens 18, cached_tokens
 * 19769, total_tokens 19792. total_tokens tells the two apart; without it, a cache larger than the prompt does.
 */
function cacheOutsidePrompt(usage, prompt, cache) {
  if (!cache) return false;
  const completion = n(get(usage, "completion_tokens", "completionTokens"));
  const total = get(usage, "total_tokens", "totalTokens");
  if (total != null && Number.isFinite(Number(total))) {
    return n(total) !== prompt + completion && n(total) === prompt + completion + cache;
  }
  return cache > prompt;
}

/**
 * Chat Completions usage (OpenRouter, OpenAI and OpenAI-compatible, Mistral). prompt_tokens includes cached
 * reads and cache writes, completion_tokens includes reasoning: the parts are subtracted so no token is
 * charged twice.
 */
export function splitUsage(usage = {}) {
  const pd = get(usage, "prompt_tokens_details", "promptTokensDetails") || {};
  const cd = get(usage, "completion_tokens_details", "completionTokensDetails") || {};
  const cached = n(get(pd, "cached_tokens", "cachedTokens") ?? get(usage, "prompt_cache_hit_tokens", "cached_tokens"));
  const write = n(get(pd, "cache_write_tokens", "cacheWriteTokens"));
  const write1h = n(get(pd, "cache_write_1h_tokens") ?? pd.cache_creation?.ephemeral_1h_input_tokens);
  const reasoning = n(get(cd, "reasoning_tokens", "reasoningTokens"));
  const prompt = n(get(usage, "prompt_tokens", "promptTokens"));
  const t = types({
    input: cacheOutsidePrompt(usage, prompt, cached + write) ? prompt : prompt - cached - write, cached, write, write1h,
    output: n(get(usage, "completion_tokens", "completionTokens")) - reasoning, reasoning,
  });
  return { types: t, promptTokens: promptOf(t) };
}

/** Responses API usage: input_tokens includes cached reads, output_tokens includes reasoning. */
export function splitResponsesUsage(usage = {}) {
  const cached = n(usage.input_tokens_details?.cached_tokens);
  const reasoning = n(usage.output_tokens_details?.reasoning_tokens);
  const t = types({ input: n(usage.input_tokens) - cached, cached, output: n(usage.output_tokens) - reasoning, reasoning });
  return { types: t, promptTokens: promptOf(t) };
}

/** Anthropic usage: input_tokens excludes cache reads and writes; thinking is inside output_tokens. */
export function splitAnthropicUsage(usage = {}) {
  const write = n(usage.cache_creation_input_tokens);
  const t = types({
    input: n(usage.input_tokens), cached: n(usage.cache_read_input_tokens), write,
    write1h: n(usage.cache_creation?.ephemeral_1h_input_tokens), output: n(usage.output_tokens),
  });
  return { types: t, promptTokens: promptOf(t) };
}

/**
 * Gemini usageMetadata: promptTokenCount includes cached content; tool results (toolUsePromptTokenCount)
 * are billed as input; thoughts are counted apart from candidates.
 */
export function splitGeminiUsage(u = {}) {
  const prompt = n(get(u, "promptTokenCount", "prompt_token_count"));
  const cached = n(get(u, "cachedContentTokenCount", "cached_content_token_count"));
  const tool = n(get(u, "toolUsePromptTokenCount", "tool_use_prompt_token_count"));
  const t = types({
    input: prompt - cached + tool, cached,
    output: n(get(u, "candidatesTokenCount", "candidates_token_count")),
    reasoning: n(get(u, "thoughtsTokenCount", "thoughts_token_count")),
  });
  return { types: t, promptTokens: promptOf(t) };
}

/** Bedrock Converse usage: inputTokens excludes cache reads and writes; cacheDetails splits writes by TTL. */
export function splitBedrockUsage(u = {}) {
  const details = get(u, "cacheDetails", "cache_details") || [];
  const write1h = details.filter((d) => String(get(d, "ttl", "TTL")).toLowerCase() === "1h")
    .reduce((s, d) => s + n(get(d, "inputTokens", "input_tokens")), 0);
  const t = types({
    input: n(get(u, "inputTokens", "input_tokens")), cached: n(get(u, "cacheReadInputTokens", "cache_read_input_tokens")),
    write: n(get(u, "cacheWriteInputTokens", "cache_write_input_tokens")), write1h,
    output: n(get(u, "outputTokens", "output_tokens")),
  });
  return { types: t, promptTokens: promptOf(t) };
}

/**
 * "us.anthropic.claude-sonnet-5-5-20261001-v1:0", a foundation-model ARN or a cross-region inference
 * profile ARN -> "anthropic/claude-sonnet-5-5-20261001-v1". An application inference profile ARN names no
 * model: undefined (pass the `model` option).
 */
export function bedrockModel(modelId) {
  let s = String(modelId || "");
  if (!s.startsWith("arn:") && s.includes("/")) return s; // already "vendor/model"
  if (s.startsWith("arn:")) {
    if (!/:(foundation-model|inference-profile)\//.test(s)) return undefined;
    s = s.slice(s.lastIndexOf("/") + 1);
  }
  const parts = s.split(".");
  if (parts.length > 2 && /^(us|us-gov|eu|apac|ap|global|jp|au|ca)$/.test(parts[0])) parts.shift();
  if (parts.length < 2) return undefined;
  const vendor = parts.shift();
  return `${vendor}/${parts.join(".").replace(/:\d+$/, "")}`;
}

const money = (x) => (x === undefined || x === null || x === "" || !Number.isFinite(Number(x)) ? undefined : Number(x));

/**
 * OpenRouter only: the generation's full cost in USD, for allocateCost: { total, prompt, completion }.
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

const PREFIX = { openrouter: "or" };
const stripModels = (m) => (m ? String(m).replace(/^models\//, "") : m);

/**
 * One response -> { generation } or { warning }. Never throws.
 * api: one of APIS. ctx.provider: the rate card provider (needed for OpenAI-compatible endpoints the SDK
 * can't recognise). ctx.model: the model when the response doesn't name it (Gemini without modelVersion,
 * Bedrock). ctx.tier: the requested service tier. ctx.id: an id when the response has none (Bedrock's request id).
 */
export function toGeneration(api, response, ctx = {}, models = MODELS) {
  if (!response) return { warning: "no response" };
  const r = response;
  let usage, split, id, created, tier, model, cost = {};
  let provider = ctx.provider;
  switch (api) {
    case "openrouter":
    case "openai":
    case "mistral":
      usage = r.usage;
      if (!usage) return { warning: "response has no usage block" };
      split = splitUsage(usage);
      id = r.id; created = r.created; tier = r.service_tier ?? r.serviceTier; model = r.model;
      if (api === "openrouter") cost = generationCost(usage);
      if (api === "mistral") provider ??= "mistral";
      break;
    case "openai-responses":
      usage = r.usage;
      if (!usage) return { warning: "response has no usage block" };
      split = splitResponsesUsage(usage);
      id = r.id; created = r.created_at; tier = r.service_tier; model = r.model;
      break;
    case "anthropic":
      usage = r.usage;
      if (!usage) return { warning: "response has no usage block" };
      split = splitAnthropicUsage(usage);
      id = r.id; tier = usage.service_tier; model = r.model;
      provider ??= "anthropic";
      break;
    case "gemini":
      usage = get(r, "usageMetadata", "usage_metadata");
      if (!usage) return { warning: "response has no usageMetadata" };
      split = splitGeminiUsage(usage);
      id = get(r, "responseId", "response_id"); model = stripModels(get(r, "modelVersion", "model_version") ?? ctx.model);
      tier = get(usage, "serviceTier", "service_tier");
      provider ??= "google";
      break;
    case "bedrock": {
      usage = r.usage;
      if (!usage) return { warning: "response has no usage block" };
      split = splitBedrockUsage(usage);
      id = r.$metadata?.requestId ?? r.ResponseMetadata?.RequestId;
      const slug = bedrockModel(ctx.model);
      if (!slug && !ctx.provider) return { warning: `can't tell the model from ${ctx.model}: pass the model option as "vendor/model"` };
      if (slug) { [provider, model] = [ctx.provider ?? slug.split("/")[0], slug.split("/").slice(1).join("/")]; }
      break;
    }
    default:
      return { warning: `unknown api ${api}` };
  }
  model = model ?? ctx.model;

  // Provider and model on the rate card. OpenRouter and unknown hosts name models "author/model".
  let resolved;
  if (ctx.gateway) {
    // Through Cloudflare the response may name the model without its maker ("claude-sonnet-5-5") while the
    // request named both ("anthropic/claude-sonnet-5.5"): take the maker from the request then.
    let slug = cloudflareSlug(ctx.gateway.provider, model);
    if (!slug && ctx.requested) {
      const req = cloudflareSlug(ctx.gateway.provider, ctx.requested);
      slug = req && model && !String(model).includes("/") ? `${req.split("/")[0]}/${model}` : req;
    }
    if (!slug) return { warning: `can't tell the maker of ${model} through the Cloudflare gateway: pass the provider option` };
    resolved = resolveModel(slug, models);
  } else if (ctx.databricks) {
    // The request names the endpoint ("databricks-gpt-5-4-nano"); the response may name a dated model.
    const slug = (String(ctx.model || "").includes("/") ? ctx.model : undefined) ?? databricksSlug(ctx.requested) ??
      databricksSlug(model) ?? (provider ? `${provider}/${String(model || "").split("/").pop()}` : undefined);
    if (!slug) return { warning: `can't tell the maker of Databricks endpoint ${ctx.requested ?? model}: pass the model option as "maker/model"` };
    resolved = resolveModel(slug, models);
  } else if (ctx.snowflake) {
    // Cortex answers with the model name it was asked for ("claude-haiku-4-5", "openai-gpt-4.1").
    const slug = (String(ctx.model || "").includes("/") ? ctx.model : undefined) ?? snowflakeSlug(ctx.requested) ??
      snowflakeSlug(model) ?? (provider ? `${provider}/${String(model || "").split("/").pop()}` : undefined);
    if (!slug) return { warning: `can't tell the maker of Cortex model ${ctx.requested ?? model}: pass the model option as "maker/model"` };
    resolved = resolveModel(slug, models);
  } else if (api === "openrouter" || (!provider && String(model || "").includes("/"))) resolved = resolveModel(model, models);
  else if (provider) resolved = resolveModel(`${provider}/${String(model || "").split("/").pop()}`, models);
  else return { warning: `can't tell the provider of ${model}: pass the provider option` };
  if (!resolved.provider) return { warning: `provider of ${model} is not on the managed rate cards` };
  if (!resolved.model) return { warning: "response names no model: pass the model option" };

  // Claude through Cortex's OpenAI-compatible API reports a cache write as cached_tokens, like a read
  // (CORTEX_REST_API_USAGE_HISTORY has the real split). Leave those tokens to backfillSnowflake, whose
  // events for them are named by their true type; Input and Output keep the live split.
  let note;
  if (ctx.snowflake && api !== "anthropic" && resolved.provider === "anthropic" && split.types["Cached Input"] > 0 &&
      !split.types["Cache Write"] && !split.types["Cache Write 1h"]) {
    note = `Cortex doesn't say whether Claude's ${split.types["Cached Input"]} cached tokens were read from or written to ` +
      "the cache: they are not billed live. Run backfillSnowflake to bill them, or call Claude through Cortex's " +
      "Messages API with the Anthropic client";
    const t = { ...split.types, "Cached Input": 0 };
    split = { types: t, promptTokens: promptOf(t) };
  }
  const prefix = PREFIX[api] ?? (api === "bedrock" ? "bedrock" : resolved.provider);
  return {
    generation: {
      reference: ctx.reference ?? (id ? `${prefix}-${String(id).split(":")[0]}` : undefined),
      provider: resolved.provider, model: resolved.model, known: resolved.known,
      created: created ? new Date(Number(created) * 1000) : undefined,
      tier: tier ?? ctx.tier, ...split, cost, ...(note ? { note } : {}),
    },
  };
}
