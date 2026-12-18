// @solvimon/openrouter: send LLM token usage to Solvimon from inside your app.
// Works with OpenRouter, OpenAI (and OpenAI-compatible endpoints), Anthropic, Gemini, Mistral and Bedrock.
// Only token counts leave the process; prompts and completions never do.
import { AsyncLocalStorage } from "node:async_hooks";
import { responseToEvents } from "./mapping.js";
import { providerOfBaseUrl } from "./providers.js";

export { responseToEvents, generationToEvents, resolveModel, splitUsage } from "./mapping.js";
export { toGeneration, providerOfBaseUrl, bedrockModel, APIS } from "./providers.js";

const HOSTS = { live: "https://api.solvimon.com/v1", test: "https://test.api.solvimon.com/v1" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const context = new AsyncLocalStorage();

/**
 * Bill every tracked call made inside fn to this customer, for SDKs whose requests have no user field
 * (Gemini, Mistral, Bedrock) or to set it once per incoming request. Returns fn's result.
 */
export function withCustomer(customer, fn) {
  return context.run(customer, fn);
}

export class SolvimonUsage {
  /**
   * @param {object} o
   * @param {string} o.apiKey            Solvimon API key (server side only, never in a browser)
   * @param {"live"|"test"} o.environment which Solvimon environment the key belongs to
   */
  constructor({ apiKey, environment, baseUrl, defaultCustomer, flushAt = 100, flushIntervalMs = 1000,
    maxRetries = 5, fetch: fetchImpl = globalThis.fetch, onError = (e) => console.warn("[solvimon]", e.message) } = {}) {
    if (!apiKey) throw new Error("SolvimonUsage: apiKey is required");
    if (!baseUrl && !HOSTS[environment]) throw new Error('SolvimonUsage: environment must be "live" or "test"');
    Object.assign(this, { apiKey, defaultCustomer, flushAt, flushIntervalMs, maxRetries, fetchImpl, onError });
    this.url = `${baseUrl || HOSTS[environment]}/events/ingest-list`;
    this.queue = [];
    this.sending = Promise.resolve();
    this.timer = null;
  }

  /**
   * Queue the usage of one response. Never throws. Returns the number of events queued.
   * options.api says which API the response comes from: "openrouter" (default), "openai",
   * "openai-responses", "anthropic", "gemini", "mistral" or "bedrock".
   */
  track(response, { customer, tier, api, provider, model } = {}) {
    try {
      customer = customer ?? context.getStore() ?? this.defaultCustomer;
      const { events, warning } = responseToEvents(response, { customer, tier, api, provider, model });
      if (warning) this.onError(new Error(`${response?.id || response?.responseId || "response"}: ${warning}`));
      if (!events.length) return 0;
      this.queue.push(...events);
      if (this.queue.length >= this.flushAt) this.flush();
      else if (!this.timer) {
        this.timer = setTimeout(() => this.flush(), this.flushIntervalMs);
        this.timer.unref?.(); // never keep the process alive just for usage
      }
      return events.length;
    } catch (e) {
      this.onError(e);
      return 0;
    }
  }

  /** Send everything queued. Await this before a serverless function returns or a process exits. */
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const batch = this.queue.splice(0);
    if (batch.length) this.sending = this.sending.then(() => this.#send(batch));
    return this.sending;
  }

  async #send(batch) {
    for (let i = 0; i < batch.length; i += 500) {
      const chunk = batch.slice(i, i + 500);
      for (let attempt = 0; ; attempt++) {
        let status = 0, text = "";
        try {
          const res = await this.fetchImpl(this.url, {
            method: "POST",
            headers: { "X-API-KEY": this.apiKey, "Content-Type": "application/json" },
            body: JSON.stringify({ meter_datas: chunk }),
          });
          status = res.status;
          if (res.ok) break;
          text = (await res.text()).slice(0, 300);
        } catch (e) {
          text = e.message; // network error: retry
        }
        // 4xx other than 429 will not get better: report and drop. Retries are safe because
        // every event has a fixed reference and Solvimon ignores references it has seen.
        const retryable = status === 0 || status === 429 || status >= 500;
        if (!retryable || attempt >= this.maxRetries) {
          this.onError(Object.assign(new Error(`Solvimon ${status || "network error"}: ${text}`), { events: chunk }));
          break;
        }
        await sleep(Math.min(500 * 2 ** attempt, 15000));
      }
    }
  }

  /** Flush and stop the timer. */
  async shutdown() {
    await this.flush();
  }
}

// Wrap a stream so usage is tracked when it ends (or the caller stops reading). see(chunk) is called for
// every chunk; done() runs once at the end. Everything else on the stream object passes through.
function wrapStream(stream, see, done) {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done();
  };
  const iterate = async function* () {
    try {
      for await (const chunk of stream) {
        try { see(chunk); } catch { /* tracking never breaks the stream */ }
        yield chunk;
      }
    } finally {
      finish();
    }
  };
  return new Proxy(stream, {
    get(target, prop, recv) {
      if (prop === Symbol.asyncIterator) return () => iterate()[Symbol.asyncIterator]();
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

// Track a call's result without changing what the caller gets back. An APIPromise (openai, anthropic) stays
// one, so .withResponse() and .asResponse() keep working.
function after(promise, fn) {
  if (promise && typeof promise._thenUnwrap === "function") return promise._thenUnwrap((data) => fn(data));
  return Promise.resolve(promise).then(fn);
}

// Proxy target so the members named in tree (nested objects, or replacement values) are swapped in.
function overlay(target, tree, cache = new WeakMap()) {
  if (!target || (typeof target !== "object" && typeof target !== "function")) return target;
  return new Proxy(target, {
    get(t, p, r) {
      if (!Object.prototype.hasOwnProperty.call(tree, p)) return Reflect.get(t, p, r);
      const v = tree[p];
      if (typeof v === "function" || !v || v.constructor !== Object) return v;
      const inner = Reflect.get(t, p, r);
      if (!inner) return inner;
      if (!cache.has(inner)) cache.set(inner, overlay(inner, v, cache));
      return cache.get(inner);
    },
  });
}

/** Which API a client speaks: "openrouter", "openai", "anthropic", "gemini", "mistral" or "bedrock". */
export function detectApi(client) {
  if (typeof client?.models?.generateContent === "function") return "gemini";
  if (typeof client?.chat?.complete === "function") return "mistral";
  if (typeof client?.send === "function" && client?.middlewareStack) return "bedrock";
  if (typeof client?.messages?.create === "function" && !client?.chat?.completions) return "anthropic";
  if (typeof client?.chat?.completions?.create === "function" || typeof client?.responses?.create === "function") {
    const host = client.baseURL ? providerOfBaseUrl(client.baseURL) : "openrouter"; // no baseURL: as before, OpenRouter
    return host === "openrouter" ? "openrouter" : "openai";
  }
  return undefined;
}

const TIER_OF = (params) => {
  const t = params?.service_tier ?? params?.serviceTier;
  return typeof t === "object" ? t?.type : t;
};

/**
 * Wrap an LLM client so every call's usage is queued for Solvimon. The client keeps working as before.
 * Supported: OpenAI SDK clients (OpenRouter, OpenAI, Azure and OpenAI-compatible endpoints; chat.completions
 * and responses), Anthropic, @google/genai, Mistral and Bedrock Runtime (Converse). Adds client.solvimon.
 *
 * The customer is, in order: options.customer (a string, or a function of the request params), the customer
 * set with withCustomer(), the request's own user field (OpenAI `user` / `safety_identifier`, Anthropic
 * `metadata.user_id`), then options.defaultCustomer.
 */
export function withSolvimon(client, options = {}) {
  const usage = options.usage instanceof SolvimonUsage ? options.usage : new SolvimonUsage(options);
  const api = options.api ?? detectApi(client);
  if (!api) throw new Error("withSolvimon: unsupported client; pass options.api or call client.solvimon.track() yourself");
  const hostProvider = api === "openai" ? providerOfBaseUrl(client.baseURL) : undefined;
  const provider = options.provider ?? (hostProvider !== "openrouter" ? hostProvider : undefined);

  const customerOf = (params, fromRequest) =>
    (typeof options.customer === "function" ? options.customer(params) : options.customer) ??
    context.getStore() ?? fromRequest ?? undefined;
  const track = (res, a, params, ctx) => {
    usage.track(res, { api: a, provider, tier: TIER_OF(params), model: options.model, ...ctx });
    return res;
  };

  const tree = { solvimon: usage };

  if (api === "openrouter" || api === "openai") {
    const chat = client.chat?.completions;
    if (chat?.create) {
      tree.chat = { completions: {
        create(params = {}, reqOptions) {
          const customer = customerOf(params, params.user ?? params.safety_identifier);
          if (params.stream) {
            params = { ...params, stream_options: { include_usage: true, ...params.stream_options } };
            return after(chat.create(params, reqOptions), (stream) => {
              let last = null;
              return wrapStream(stream, (c) => { if (c?.usage) last = c; },
                () => last && track(last, api, params, { customer }));
            });
          }
          return after(chat.create(params, reqOptions), (res) => track(res, api, params, { customer }));
        },
      } };
    }
    const responses = client.responses;
    if (responses?.create) {
      tree.responses = {
        create(params = {}, reqOptions) {
          const customer = customerOf(params, params.user ?? params.safety_identifier);
          // Through OpenRouter the model is "author/model", which names its provider.
          const ctx = { customer };
          if (params.stream) {
            return after(responses.create(params, reqOptions), (stream) => {
              let final = null;
              return wrapStream(stream, (e) => { if (e?.response?.usage) final = e.response; },
                () => final && track(final, "openai-responses", params, ctx));
            });
          }
          return after(responses.create(params, reqOptions), (res) => track(res, "openai-responses", params, ctx));
        },
      };
    }
  } else if (api === "anthropic") {
    const messages = client.messages;
    tree.messages = {
      // messages.stream() calls this create through the proxy, so it is covered too.
      create(params = {}, reqOptions) {
        const customer = customerOf(params, params.metadata?.user_id);
        if (params.stream) {
          return after(messages.create(params, reqOptions), (stream) => {
            let msg = null;
            return wrapStream(stream, (e) => {
              if (e?.type === "message_start") msg = { ...e.message, usage: { ...e.message?.usage } };
              else if (e?.type === "message_delta" && msg && e.usage) {
                for (const [k, v] of Object.entries(e.usage)) if (v !== null && v !== undefined) msg.usage[k] = v;
              }
            }, () => msg && track(msg, "anthropic", params, { customer }));
          });
        }
        return after(messages.create(params, reqOptions), (res) => track(res, "anthropic", params, { customer }));
      },
    };
  } else if (api === "gemini") {
    const models = client.models;
    const ctxOf = (params) => ({ customer: customerOf(params), model: options.model ?? params?.model });
    tree.models = {
      generateContent(params) {
        const ctx = ctxOf(params);
        return models.generateContent(params).then((res) => track(res, "gemini", params, ctx));
      },
      generateContentStream(params) {
        const ctx = ctxOf(params);
        return models.generateContentStream(params).then((stream) => {
          let last = null;
          return wrapStream(stream, (c) => { if (c?.usageMetadata) last = c; }, () => last && track(last, "gemini", params, ctx));
        });
      },
    };
  } else if (api === "mistral") {
    const chat = client.chat;
    tree.chat = {
      complete(params, reqOptions) {
        const customer = customerOf(params);
        return chat.complete(params, reqOptions).then((res) => track(res, "mistral", params, { customer }));
      },
      stream(params, reqOptions) {
        const customer = customerOf(params);
        return chat.stream(params, reqOptions).then((stream) => {
          let last = null;
          return wrapStream(stream, (e) => { if (e?.data?.usage) last = e.data; }, () => last && track(last, "mistral", params, { customer }));
        });
      },
    };
  } else if (api === "bedrock") {
    tree.send = function send(command, ...rest) {
      const name = command?.constructor?.name;
      const params = command?.input || {};
      if (name !== "ConverseCommand" && name !== "ConverseStreamCommand") return client.send(command, ...rest);
      const ctx = { customer: customerOf(params), model: options.model ?? params.modelId };
      return client.send(command, ...rest).then((out) => {
        if (name === "ConverseCommand") return track(out, "bedrock", params, ctx);
        if (!out?.stream) return out;
        let usageBlock = null;
        out.stream = wrapStream(out.stream, (e) => { if (e?.metadata?.usage) usageBlock = e.metadata.usage; },
          () => usageBlock && track({ usage: usageBlock, $metadata: out.$metadata }, "bedrock", params, ctx));
        return out;
      });
    };
  }

  return overlay(client, tree);
}
