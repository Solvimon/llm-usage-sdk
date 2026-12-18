// @solvimon/openrouter: send OpenRouter token usage to Solvimon from inside your app.
// Only token counts leave the process; prompts and completions never do.
import { responseToEvents } from "./mapping.js";

export { responseToEvents, resolveModel, splitUsage } from "./mapping.js";

const HOSTS = { live: "https://api.solvimon.com/v1", test: "https://test.api.solvimon.com/v1" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  /** Queue the usage of one OpenRouter response. Never throws. Returns the number of events queued. */
  track(response, { customer, tier } = {}) {
    try {
      const { events, warning } = responseToEvents(response, { customer: customer ?? this.defaultCustomer, tier });
      if (warning) this.onError(new Error(`${response?.id || "response"}: ${warning}`));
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

// Wrap a stream so usage is tracked when it ends. The last OpenRouter chunk carries the usage.
function wrapStream(stream, onDone) {
  let last = null;
  const iterate = async function* () {
    try {
      for await (const chunk of stream) {
        if (chunk?.usage) last = chunk;
        yield chunk;
      }
    } finally {
      if (last) onDone(last);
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

/**
 * Wrap an OpenAI-compatible client pointed at OpenRouter. chat.completions.create keeps working as
 * before; afterwards the usage is queued for Solvimon. The customer is the request's `user`, or
 * options.customer(params), or options.defaultCustomer.
 */
export function withSolvimon(client, options = {}) {
  const usage = options.usage instanceof SolvimonUsage ? options.usage : new SolvimonUsage(options);
  const customerOf = (params) =>
    (typeof options.customer === "function" ? options.customer(params) : options.customer) ?? params?.user;

  const create = async (params = {}, reqOptions) => {
    const customer = customerOf(params);
    const tier = params.service_tier;
    if (params.stream) {
      params = { ...params, stream_options: { include_usage: true, ...params.stream_options } };
      const stream = await client.chat.completions.create(params, reqOptions);
      return wrapStream(stream, (last) => usage.track(last, { customer, tier }));
    }
    const res = await client.chat.completions.create(params, reqOptions);
    usage.track(res, { customer, tier });
    return res;
  };

  const completions = new Proxy(client.chat.completions, {
    get: (t, p, r) => (p === "create" ? create : Reflect.get(t, p, r)),
  });
  const chat = new Proxy(client.chat, { get: (t, p, r) => (p === "completions" ? completions : Reflect.get(t, p, r)) });
  return new Proxy(client, {
    get: (t, p, r) => {
      if (p === "chat") return chat;
      if (p === "solvimon") return usage; // client.solvimon.flush()
      return Reflect.get(t, p, r);
    },
  });
}
