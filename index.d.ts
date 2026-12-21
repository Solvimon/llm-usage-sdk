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
  /** Send as soon as this many events are queued. Default 50 (Solvimon's limit per request). */
  flushAt?: number;
  /** Otherwise send this long after the first queued event. Default 1000 ms. */
  flushIntervalMs?: number;
  /** Retries on network errors, 429 and 5xx, with backoff. Default 5. */
  maxRetries?: number;
  /**
   * A durable buffer: each batch is saved here before it is sent and removed once Solvimon took it (or refused it
   * for good). What Solvimon could not take stays and is sent again later. See fileStore.
   */
  store?: UsageStore;
  /** While something is kept in the store, try to send it again this often. Default 60000 ms; 0 turns it off. */
  retryStoredMs?: number;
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
  /**
   * For trackEvent's meters: setup creates a missing meter, property or value (properties as STRING, values as NUMBER
   * or AMOUNT); autoEnum adds new values to an ENUM property's list. Both default to false: an event for a meter or
   * field the platform doesn't have goes to onError.
   */
  eventMeters?: { setup?: boolean; autoEnum?: boolean };
  /**
   * Where events Solvimon refused (an unknown customer, a model the meter doesn't list yet, a missing meter) wait to be
   * sent again, so a fix later still bills them. Default: the store's rejected folder with fileStore, otherwise memory
   * (at most 10000 events). false drops them after onError, as before 0.13.0.
   */
  rejectedStore?: UsageStore | false;
  /** While refused events wait, send them again this often. Default 600000 ms (10 minutes); 0 turns it off. */
  retryRejectedMs?: number;
  /** Called for each change the SDK makes to a custom meter. Default: console.info. */
  onMeterChange?: (message: string) => void;
  fetch?: typeof fetch;
  /** Called for dropped events and warnings (unknown model, missing customer). Default: console.warn. */
  onError?: (error: Error & { events?: MeterData[]; stored?: boolean; rejected?: boolean; count?: number }) => void;
}

/** Where failed batches wait. Each method may return a Promise. */
export interface UsageStore {
  /** Keep one batch (at most 50 events); return its id. */
  save(events: MeterData[]): string | Promise<string>;
  /** Every kept batch, oldest first. */
  list(): Array<{ id: string; events: MeterData[] }> | Promise<Array<{ id: string; events: MeterData[] }>>;
  /** Forget a batch. */
  remove(id: string): void | Promise<void>;
}

/** One usage event for any meter: see SolvimonUsage.trackEvent. */
export interface UsageEvent {
  /** The meter's reference. Not llm_token_usage: use track() for LLM usage. */
  meter: string;
  /** Default: withCustomer's, then defaultCustomer. */
  customer?: string;
  /** The meter's properties, { reference: value }; values are sent as strings, null/undefined left out. */
  properties?: Record<string, string | number | boolean | null | undefined>;
  /** The meter's values, at least one: a number, or { amount, currency } for an AMOUNT value. */
  values: Record<string, number | string | { amount: number | string; currency: string }>;
  /** Idempotency key: Solvimon drops a reference it has seen. Default: generated per call. */
  reference?: string;
  /** When it happened: a Date, an ISO string or epoch seconds. Default: now. */
  timestamp?: Date | string | number;
}

/** trackEvent's options -> one Solvimon meter_data. Throws on a bad event. */
export declare function toEvent(event: UsageEvent): MeterData;

/** A store that keeps one JSON file per batch in dir (created when needed). */
export declare function fileStore(dir: string): UsageStore & { dir: string; rejected: UsageStore & { dir: string } };
/** A store in memory, at most maxEvents events: the oldest batch goes first, and onEvict gets it. */
export declare function memoryStore(maxEvents?: number, onEvict?: (events: MeterData[]) => void): UsageStore;
/** Add model names (the managed meter's llm_model list) to the ones the SDK matches responses to. */
export declare function learnModels(names: string[]): void;

export declare class SolvimonUsage {
  constructor(options: SolvimonUsageOptions);
  /** Queue the usage of one response. Never throws. Returns the number of events queued. */
  track(response: OpenRouterResponse | object, options?: TrackOptions): number;
  /** Queue one generation (from logToGeneration) as events. Never throws. */
  trackGeneration(generation: Generation, options?: { customer?: string; properties?: Record<string, string>; response?: unknown }): number;
  /** Queue one event for any meter (API calls, storage, seats, ...). Never throws; a bad event goes to onError. Returns 1 or 0. */
  trackEvent(event: UsageEvent): number;
  /** Send everything queued. Await before a serverless function returns or the process exits. */
  flush(): Promise<void>;
  /** Send what the store kept, oldest first; stops at the first batch Solvimon still can't take. Resolves to events sent. */
  resendStored(): Promise<number>;
  /** Send the events Solvimon refused again; what it still refuses waits for the next try. Resolves to events taken. */
  resendRejected(): Promise<number>;
  /** The events that wait in the rejected store. */
  rejected(): Promise<MeterData[]>;
  /** Forget every refused event that waits. Resolves to the number forgotten. */
  clearRejected(): Promise<number>;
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
  /**
   * Cloudflare AI Gateway: detected from a gateway.ai.cloudflare.com or api.cloudflare.com/.../ai base URL. Pass
   * "cloudflare" for a gateway on a custom domain, false to treat the client as a direct one.
   */
  gateway?: "cloudflare" | "databricks" | "snowflake" | false;
  /**
   * Through a gateway, add the customer to the request's cf-aig-metadata (solvimon_customer); on Databricks, add
   * the customer and endpoint to its usage_context. Default true.
   */
  gatewayMetadata?: boolean;
  /**
   * Add stream_options.include_usage to OpenAI-style streams so they end with usage. Default: only for endpoints
   * known to take it (OpenAI, Azure OpenAI, OpenRouter, Databricks, Snowflake, Cloudflare to OpenAI or OpenRouter).
   * true adds it anyway, false never. A stream that ends without usage goes to onError.
   */
  streamUsage?: boolean;
}

/** One call's usage, split per token type, before it becomes events. */
export interface Generation {
  reference?: string;
  provider: string;
  model: string;
  known: boolean;
  created?: Date;
  tier?: string;
  types: Record<string, number>;
  promptTokens: number;
  cost?: Record<string, unknown>;
}

/** A Cloudflare AI Gateway log entry, as GET /ai-gateway/gateways/{id}/logs returns it (the fields used). */
export interface CloudflareLog {
  id: string;
  created_at: string;
  provider?: string;
  model?: string;
  success?: boolean;
  cached?: boolean;
  tokens_in?: number;
  tokens_out?: number;
  metadata?: Record<string, unknown> | string | null;
  usage_metadata?: Record<string, number> | null;
  collect_log_payload?: boolean;
  [key: string]: unknown;
}

export interface BackfillCloudflareOptions {
  accountId: string;
  gatewayId: string;
  /** A Cloudflare API token with AI Gateway Read. */
  apiToken: string;
  usage: SolvimonUsage;
  /** Exclusive. Default 24 hours ago. Pass the previous run's cursor to resume. */
  since?: Date | string;
  /** Default now minus settleMs. */
  until?: Date | string;
  /** Logs land after the call ends: the default until stays this far behind now. Default 5 minutes. */
  settleMs?: number;
  /** Default: the log's solvimon_customer metadata, then usage's defaultCustomer. */
  customer?: string | ((log: CloudflareLog) => string | undefined);
  /** Read each stored response so tokens split exactly as the live wrapper splits them. Default true. */
  bodies?: boolean;
  maxLogs?: number;
  fetch?: typeof fetch;
}

export interface BackfillCloudflareResult {
  /** The last log read: the next run's since. */
  cursor: string;
  logs: number;
  tracked: number;
  events: number;
  skipped: { noCustomer: number; noTokens: number; unmapped: number };
}

/**
 * Queue the usage in a Cloudflare AI Gateway's logs. Events are named cf-<log id>-<token type>, as the live
 * wrapper names them, so calls already tracked live are not billed twice.
 */
export declare function backfillCloudflare(options: BackfillCloudflareOptions): Promise<BackfillCloudflareResult>;

/** One gateway log entry (and its stored response body, if read) -> a generation named cf-<log id>. */
export declare function logToGeneration(log: CloudflareLog, body?: unknown):
  { generation: Generation; warning?: undefined; skip?: undefined } | { skip: string } | { warning: string };

/** The customer a log names in its metadata, or undefined. */
export declare function customerOfLog(log: CloudflareLog): string | undefined;

/** A gateway response's headers -> its log id, and whether it was a cache hit. */
export declare function gatewayResponse(headers: Headers | Record<string, string> | undefined): { logId?: string; cached: boolean };

/** A Cloudflare AI Gateway base URL -> its account, gateway and provider; undefined for any other URL. */
export declare function cloudflareGateway(baseUrl: string): { account: string; gateway?: string; provider?: string } | undefined;

/** A gateway provider and model name -> "maker/model", or undefined. */
export declare function cloudflareSlug(provider: string | undefined, model: string): string | undefined;

/** The cf-aig-metadata key holding the Solvimon customer: "solvimon_customer". */
export declare const CUSTOMER_KEY: "solvimon_customer";

/** A Databricks serving base URL ("https://<workspace>/serving-endpoints") -> the workspace host, or undefined. */
export declare function databricksWorkspace(baseUrl: string): { host: string } | undefined;

/** A Databricks endpoint or model name -> "maker/model" ("databricks-gpt-5-4-nano" -> "openai/gpt-5-4-nano"), or undefined. */
export declare function databricksSlug(name: string): string | undefined;

/** The usage_context key the wrapper sets to the endpoint name: "solvimon_endpoint". */
export declare const DATABRICKS_ENDPOINT_KEY: "solvimon_endpoint";

/** A system.serving.endpoint_usage row as backfillDatabricks selects it (values as the SQL API returns them). */
export interface DatabricksUsageRow {
  databricks_request_id: string;
  request_time_ms: string | number;
  status_code?: string | number;
  input_token_count: string | number;
  output_token_count: string | number;
  /** JSON text or a map; solvimon_customer and solvimon_endpoint are read from it. */
  usage_context?: string | Record<string, string> | null;
  served_entity_id?: string;
  endpoint_name?: string | null;
  entity_name?: string | null;
}

export interface BackfillDatabricksOptions {
  /** The workspace URL, e.g. https://dbc-1234.cloud.databricks.com. */
  host: string;
  /** A Databricks token with the sql scope that can read system.serving. */
  token: string;
  /** The SQL warehouse to run the query on. */
  warehouseId: string;
  usage: SolvimonUsage;
  /** Exclusive. Default 24 hours ago. */
  since?: Date | string;
  /** Default now minus settleMs. */
  until?: Date | string;
  /** Rows land in the table some minutes after the call. Default 1 hour. */
  settleMs?: number;
  /** Default: the row's usage_context solvimon_customer, then usage.defaultCustomer. */
  customer?: string | ((row: DatabricksUsageRow) => string | undefined);
  /** served_entity_id or endpoint name -> endpoint name or "maker/model", for rows nothing else names. */
  endpoints?: Record<string, string>;
  maxRows?: number;
  pageSize?: number;
  fetch?: typeof fetch;
}

export interface BackfillDatabricksResult {
  /** Pass as the next run's since. */
  cursor: string;
  rows: number;
  tracked: number;
  events: number;
  skipped: { noCustomer: number; noTokens: number; unmapped: number };
}

/**
 * Queue the usage in system.serving.endpoint_usage. Events are named dbx-<request id>-<token type>, as the live
 * wrapper names them, so a call already tracked live is not billed twice. Only input and output counts exist there.
 */
export declare function backfillDatabricks(options: BackfillDatabricksOptions): Promise<BackfillDatabricksResult>;

/** One usage row -> a generation named dbx-<request id>. */
export declare function rowToGeneration(row: DatabricksUsageRow, endpoints?: Record<string, string>):
  { generation: Generation; warning?: undefined; skip?: undefined } | { generation?: undefined; warning: string } | { generation?: undefined; skip: string };

/** The customer a usage row names in its usage_context, or undefined. */
export declare function customerOfRow(row: DatabricksUsageRow): string | undefined;

/** A Snowflake Cortex base URL ("https://<account>.snowflakecomputing.com/api/v2/cortex/v1") -> the account host, or undefined. */
export declare function snowflakeAccount(baseUrl: string): { host: string } | undefined;

/** A Cortex model name -> "maker/model" ("claude-3-7-sonnet" -> "anthropic/claude-sonnet-3-7"), or undefined. */
export declare function snowflakeSlug(name: string): string | undefined;

/** A Cortex usage row as backfillSnowflake selects it (column names lower-cased, values as the SQL API returns them). */
export interface SnowflakeUsageRow {
  /** REQUEST_ID for REST calls; query id, function, model and time for AI SQL rows. */
  id: string;
  time_ms: string | number;
  model_name: string;
  tokens?: string | number | null;
  /** JSON text: {"input": .., "output": .., "cache_read_input": .., ...}. */
  tokens_granular?: string | Record<string, unknown> | null;
  query_tag?: string | null;
  user_id?: string | number | null;
  function_name?: string | null;
  source?: "rest" | "aisql";
}

export interface BackfillSnowflakeOptions {
  /** https://<account>.snowflakecomputing.com */
  host: string;
  /** A programmatic access token, or a key-pair JWT / OAuth token with tokenType. Needs read access to SNOWFLAKE.ACCOUNT_USAGE. */
  token: string;
  /** Default "PROGRAMMATIC_ACCESS_TOKEN". */
  tokenType?: "PROGRAMMATIC_ACCESS_TOKEN" | "KEYPAIR_JWT" | "OAUTH";
  warehouse?: string;
  role?: string;
  usage: SolvimonUsage;
  /** "rest" (default): Cortex REST API calls. "aisql": AI_COMPLETE and the other AI SQL functions. */
  source?: "rest" | "aisql";
  /** Exclusive. Default 24 hours ago. */
  since?: Date | string;
  /** Default now minus settleMs. */
  until?: Date | string;
  /** ACCOUNT_USAGE views lag by up to a few hours. Default 3 hours. */
  settleMs?: number;
  /** Default: the row's QUERY_TAG solvimon_customer, then usage.defaultCustomer. */
  customer?: string | ((row: SnowflakeUsageRow) => string | undefined);
  /** Cortex model name -> "maker/model", for models the SDK can't place. */
  modelMap?: Record<string, string>;
  maxRows?: number;
  pageSize?: number;
  fetch?: typeof fetch;
}

/**
 * Queue Cortex usage from SNOWFLAKE.ACCOUNT_USAGE. REST calls are named sf-<request id>-<token type>, as the live
 * wrapper names them, so a call already tracked live is not billed twice. Not yet run against a Cortex-enabled account.
 */
export declare function backfillSnowflake(options: BackfillSnowflakeOptions): Promise<BackfillDatabricksResult>;

/** One Cortex usage row -> a generation named sf-<request id> (REST) or sfq-<id> (AI SQL). */
export declare function snowflakeRowToGeneration(row: SnowflakeUsageRow, modelMap?: Record<string, string>):
  { generation: Generation; warning?: undefined; skip?: undefined } | { generation?: undefined; warning: string } | { generation?: undefined; skip: string };

/** TOKENS_GRANULAR -> token counts per type, or undefined when it names none. */
export declare function splitGranular(granular: string | Record<string, unknown> | null | undefined):
  { input: number; cached: number; write: number; output: number; reasoning: number } | undefined;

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
