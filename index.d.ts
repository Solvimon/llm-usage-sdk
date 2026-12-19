export type TokenType = "Input" | "Cached Input" | "Cache Write" | "Cache Write 1h" | "Output" | "Reasoning";

export interface MeterData {
  meter_reference: string;
  customer_reference: string;
  reference: string;
  timestamp: string;
  meter_properties: { reference: string; value: string }[];
  meter_values: ({ reference: string; number: string } | { reference: string; amount: { quantity: string; currency: string } })[];
}

/** Which API a response comes from. */
export type Api = "openrouter" | "openai" | "openai-responses" | "anthropic" | "gemini" | "mistral" | "bedrock";

export interface TrackOptions {
  /** Solvimon customer reference. Defaults to withCustomer()'s, then defaultCustomer. */
  customer?: string;
  /** The requested service tier, when the response doesn't say. */
  tier?: string;
  /** Default "openrouter". */
  api?: Api;
  /** Rate card provider (e.g. "deepseek") for an OpenAI-compatible endpoint the SDK doesn't recognise. */
  provider?: string;
  /** Model when the response doesn't name it: Gemini's request model, Bedrock's modelId, or "vendor/model". */
  model?: string;
  /** A custom meter's own properties for this response, { reference: value }. Ignored on the managed meter. */
  properties?: Record<string, string | number | boolean | null | undefined>;
}

/** The SDK's fields: properties provider ... promptTokens, values tokens and cost. */
export type MeterPropertyField = "provider" | "model" | "serviceTier" | "tokenType" | "promptTokens";
export type MeterValueField = "tokens" | "cost";

export interface MeterInfo {
  customer?: string;
  provider?: string;
  model?: string;
  serviceTier?: string;
  response: unknown;
}

/** A meter of the platform's own. */
export interface CustomMeter {
  /** The meter's reference. Not llm_token_usage: that is the managed meter. */
  reference: string;
  /**
   * The platform's property reference for each SDK field, or false to leave it out. Defaults: provider, model,
   * service_tier, token_type, prompt_tokens (never the managed meter's llm_* properties).
   */
  properties?: Partial<Record<MeterPropertyField, string | false>>;
  /** The platform's value reference for each SDK field, or false to leave cost out. Defaults: tokens, cost. */
  values?: { tokens?: string; cost?: string | false };
  /** The platform's own properties on every event, or a function of each response that returns them. */
  extraProperties?: Record<string, string | number | boolean | null | undefined>
    | ((info: MeterInfo) => Record<string, string | number | boolean | null | undefined> | undefined);
  /**
   * Create the meter, and create or add a property or value it is missing, when Solvimon refuses events for that.
   * Created properties and values are optional on the meter. Default true.
   */
  setup?: boolean;
  /** Add a value an ENUM property doesn't list (a new model, say) to its list, then send again. Default true. */
  autoEnum?: boolean;
}

export declare const MANAGED: { reference: "llm_token_usage"; managed: true; properties: Record<MeterPropertyField, string>; values: Record<MeterValueField, string> };
export declare function resolveMeter(meter?: "managed" | string | CustomMeter): object;
export declare function toMeter(events: MeterData[], meter: object, extra?: Record<string, unknown>): MeterData[];

/** The parts of an OpenRouter chat completion (or the last stream chunk) the SDK reads. */
export interface OpenRouterResponse {
  id?: string;
  model?: string;
  created?: number;
  service_tier?: string | null;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number; cache_write_1h_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  } | null;
}

/** The body of POST /v1/customers. See the Solvimon API reference for every field. */
export interface CustomerBody {
  type: "ORGANIZATION" | "INDIVIDUAL";
  organization?: { legal_name: string; [key: string]: unknown };
  individual?: { name?: string; [key: string]: unknown };
  email?: string;
  [key: string]: unknown;
}

export interface SolvimonUsageOptions {
  /** Solvimon API key. Server side only: never ship it to a browser or mobile app. */
  apiKey: string;
  /** The Solvimon environment the key belongs to. */
  environment?: "live" | "test";
  /** Overrides environment, e.g. for a proxy. */
  baseUrl?: string;
  /** Customer reference used when a request has no `user`. */
  defaultCustomer?: string;
  /** Send as soon as this many events are queued. Default 100. */
  flushAt?: number;
  /** Otherwise send this long after the first queued event. Default 1000 ms. */
  flushIntervalMs?: number;
  /** Retries on network errors, 429 and 5xx, with backoff. Default 5. */
  maxRetries?: number;
  /**
   * When Solvimon doesn't know a customer: true creates it as an ACTIVE, processing-only (role PROCESSING_ONLY)
   * organization named after its reference. A function returns the customer to create (reference, status ACTIVE and,
   * unless it sets its own, roles PROCESSING_ONLY are added), true when it created the customer itself, or null to
   * drop that customer's usage. Tried once per reference. Default: false, drop it.
   */
  createCustomer?: boolean | ((reference: string) => CustomerBody | true | null | undefined | Promise<CustomerBody | true | null | undefined>);
  /**
   * "managed" (default): Solvimon's llm_token_usage meter, which the managed LLM rate cards are built on. The SDK
   * never changes it. Or a meter of the platform's own, by reference or as a CustomMeter.
   */
  meter?: "managed" | string | CustomMeter;
  /** Called for each change the SDK makes to a custom meter. Default: console.info. */
  onMeterChange?: (message: string) => void;
  fetch?: typeof fetch;
  /** Called for dropped events and warnings (unknown model, missing customer). Default: console.warn. */
  onError?: (error: Error & { events?: MeterData[] }) => void;
}

export declare class SolvimonUsage {
  constructor(options: SolvimonUsageOptions);
  /** Queue the usage of one response. Never throws. Returns the number of events queued. */
  track(response: OpenRouterResponse | object, options?: TrackOptions): number;
  /** Send everything queued. Await before a serverless function returns or the process exits. */
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface WithSolvimonOptions extends Partial<SolvimonUsageOptions> {
  /** Reuse one SolvimonUsage across clients instead of passing apiKey/environment. */
  usage?: SolvimonUsage;
  /**
   * Customer reference, or a function of the request params. Otherwise withCustomer()'s, then the request's
   * own user field (OpenAI `user` / `safety_identifier`, Anthropic `metadata.user_id`), then defaultCustomer.
   */
  customer?: string | ((params: any) => string | undefined);
  /** Override detection of the client's API. */
  api?: Api;
  /** Rate card provider for an OpenAI-compatible endpoint the SDK doesn't recognise from its base URL. */
  provider?: string;
  /** Model for every call: needed for Bedrock application inference profiles ("vendor/model"). */
  model?: string;
}

/**
 * Wrap an LLM client so each call's usage is queued for Solvimon: an OpenAI SDK client (OpenRouter, OpenAI,
 * Azure, OpenAI-compatible endpoints), Anthropic, GoogleGenAI, Mistral or BedrockRuntimeClient.
 * Adds `client.solvimon` for flush().
 */
export declare function withSolvimon<T extends object>(client: T, options: WithSolvimonOptions): T & { solvimon: SolvimonUsage };

/** Bill every tracked call made inside fn to this customer. Returns fn's result. */
export declare function withCustomer<R>(customer: string, fn: () => R): R;

/** The API a client speaks, or undefined when it isn't supported. */
export declare function detectApi(client: unknown): Api | undefined;

/** The rate card provider of an OpenAI-compatible base URL ("openrouter" for OpenRouter), or undefined. */
export declare function providerOfBaseUrl(baseUrl: string): string | undefined;

/** A Bedrock model id or ARN as "vendor/model", or undefined for an application inference profile. */
export declare function bedrockModel(modelId: string): string | undefined;

export declare function responseToEvents(
  response: OpenRouterResponse | object,
  options?: TrackOptions & { models?: Record<string, string[]>; meter?: string },
): { events: MeterData[]; warning?: string };

export declare function resolveModel(slug: string, models?: Record<string, string[]>): { provider?: string; model: string; known: boolean };

export declare function splitUsage(usage: OpenRouterResponse["usage"]): { types: Record<TokenType, number>; promptTokens: number };
