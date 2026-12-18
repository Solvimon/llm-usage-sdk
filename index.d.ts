export type TokenType = "Input" | "Cached Input" | "Cache Write" | "Cache Write 1h" | "Output" | "Reasoning";

export interface MeterData {
  meter_reference: string;
  customer_reference: string;
  reference: string;
  timestamp: string;
  meter_properties: { reference: string; value: string }[];
  meter_values: { reference: string; number: string }[];
}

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
  fetch?: typeof fetch;
  /** Called for dropped events and warnings (unknown model, missing customer). Default: console.warn. */
  onError?: (error: Error & { events?: MeterData[] }) => void;
}

export declare class SolvimonUsage {
  constructor(options: SolvimonUsageOptions);
  /** Queue the usage of one response. Never throws. Returns the number of events queued. */
  track(response: OpenRouterResponse, options?: { customer?: string; tier?: string }): number;
  /** Send everything queued. Await before a serverless function returns or the process exits. */
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface WithSolvimonOptions extends Partial<SolvimonUsageOptions> {
  /** Reuse one SolvimonUsage across clients instead of passing apiKey/environment. */
  usage?: SolvimonUsage;
  /** Customer reference, or a function of the request params. Defaults to params.user. */
  customer?: string | ((params: any) => string | undefined);
}

/** Wrap an OpenAI-compatible client pointed at OpenRouter. Adds `client.solvimon` for flush(). */
export declare function withSolvimon<T extends { chat: { completions: { create: (...args: any[]) => any } } }>(
  client: T,
  options: WithSolvimonOptions,
): T & { solvimon: SolvimonUsage };

export declare function responseToEvents(
  response: OpenRouterResponse,
  options?: { customer?: string; tier?: string; models?: Record<string, string[]>; meter?: string },
): { events: MeterData[]; warning?: string };

export declare function resolveModel(slug: string, models?: Record<string, string[]>): { provider?: string; model: string; known: boolean };

export declare function splitUsage(usage: OpenRouterResponse["usage"]): { types: Record<TokenType, number>; promptTokens: number };
