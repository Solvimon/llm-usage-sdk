// @solvimon/llm-metering: send LLM token usage to Solvimon from inside your app.
// Works with OpenRouter, OpenAI (and OpenAI-compatible endpoints), Anthropic, Gemini, Mistral and Bedrock.
// Only token counts leave the process; prompts and completions never do.
import { AsyncLocalStorage } from "node:async_hooks";
import { responseToEvents, generationToEvents } from "./mapping.js";
import { providerOfBaseUrl, cloudflareGateway, databricksWorkspace, snowflakeAccount, learnModels, resolveModel } from "./providers.js";
import { gatewayResponse, metadataHeader, CUSTOMER_KEY } from "./cloudflare.js";
import { DATABRICKS_ENDPOINT_KEY } from "./databricks.js";
import { resolveMeter, toMeter, extraFor, MANAGED } from "./meter.js";
import { MeterKeeper, meterProblem, hasProblem } from "./setup.js";

export { responseToEvents, generationToEvents, resolveModel, splitUsage } from "./mapping.js";
export { toGeneration, learnModels, providerOfBaseUrl, bedrockModel, APIS, cloudflareGateway, cloudflareSlug, databricksWorkspace, databricksSlug, snowflakeAccount, snowflakeSlug } from "./providers.js";
export { backfillCloudflare, logToGeneration, customerOfLog, gatewayResponse, CUSTOMER_KEY } from "./cloudflare.js";
export { backfillDatabricks, rowToGeneration, customerOfRow, DATABRICKS_ENDPOINT_KEY } from "./databricks.js";
export { backfillSnowflake, snowflakeRowToGeneration, splitGranular } from "./snowflake.js";
export { MANAGED, resolveMeter, toMeter } from "./meter.js";
export { fileStore, memoryStore } from "./store.js";
import { memoryStore } from "./store.js";

const HOSTS = { live: "https://api.solvimon.com/v1", test: "https://test.api.solvimon.com/v1" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The index of the event an ingest error is about, from "meter_datas.<n>" in its resource_id or field.
function badEvent(text, count) {
  let err;
  try { err = JSON.parse(text); } catch { return undefined; }
  for (const where of [err?.resource_id, err?.field]) {
    const m = /^meter_datas\.(\d+)\./.exec(where || "");
    if (m && Number(m[1]) < count) return Number(m[1]);
  }
  return undefined;
}

// The property an "INVALID_FIELD meter_datas.<n>..meter_properties.<m>.value" error refused, as {reference, value}.
function refusedProperty(text, event) {
  try {
    const m = /meter_properties\.(\d+)\.value$/.exec(JSON.parse(text).field || "");
    const p = m && event.meter_properties?.[Number(m[1])];
    return p?.reference ? p : undefined;
  } catch {
    return undefined;
  }
}

function parse(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function unknownCustomer(status, text) {
  try {
    const err = JSON.parse(text);
    return status === 404 && err.resource_type === "CUSTOMER";
  } catch {
    return false;
  }
}

function referenceTaken(status, text) {
  try {
    const err = JSON.parse(text);
    return status === 400 && err.field === "reference" && /already in use/i.test(err.message || "");
  } catch {
    return false;
  }
}

// What createCustomer creates: an ACTIVE (Solvimon refuses usage for a DRAFT customer) processing-only customer, so
// it gets no invoices of its own. createCustomer: true makes it an organization named after its reference.
const CREATED = { status: "ACTIVE", roles: ["PROCESSING_ONLY"] };
const newCustomer = (reference) => ({ reference, type: "ORGANIZATION", ...CREATED, organization: { legal_name: reference } });

const context = new AsyncLocalStorage();

/**
 * Bill every tracked call made inside fn to this customer, for SDKs whose requests have no user field
 * (Gemini, Mistral, Bedrock) or to set it once per incoming request. Returns fn's result.
 */
export function withCustomer(customer, fn) {
  return context.run(customer, fn);
}

const MAX_BATCH = 50; // Solvimon's limit on meter_datas per ingest request

const isoSeconds = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z"); // Solvimon refuses milliseconds

// A timestamp option -> Solvimon's format: a Date, an ISO string, or epoch seconds (or milliseconds).
function eventTime(t) {
  if (t === undefined || t === null) return isoSeconds(new Date());
  const d = t instanceof Date ? t : typeof t === "number" ? new Date(t < 1e12 ? t * 1000 : t) : new Date(t);
  if (isNaN(d)) throw new Error(`trackEvent: timestamp ${t} is not a date`);
  return isoSeconds(d);
}

/** trackEvent's options -> one Solvimon meter_data. Throws on a bad event. */
export function toEvent({ meter, customer, properties, values, reference, timestamp } = {}) {
  if (!meter || typeof meter !== "string") throw new Error("trackEvent: meter (a meter reference) is required");
  if (meter === MANAGED.reference) throw new Error(`trackEvent: ${meter} is the managed LLM meter: use track() for it`);
  if (!customer) throw new Error(`trackEvent ${meter}: no customer: pass customer or set defaultCustomer`);
  const meterValues = Object.entries(values || {}).map(([ref, v]) => {
    if (typeof v === "number" || typeof v === "bigint" || (typeof v === "string" && v.trim() !== "")) {
      if (!Number.isFinite(Number(v))) throw new Error(`trackEvent ${meter}: value ${ref} is not a number: ${v}`);
      return { reference: ref, number: String(v) };
    }
    if (v && typeof v === "object" && v.amount !== undefined && v.currency) {
      if (!Number.isFinite(Number(v.amount))) throw new Error(`trackEvent ${meter}: value ${ref} amount is not a number`);
      return { reference: ref, amount: { quantity: String(v.amount), currency: String(v.currency) } };
    }
    throw new Error(`trackEvent ${meter}: value ${ref} must be a number or { amount, currency }`);
  });
  if (!meterValues.length) throw new Error(`trackEvent ${meter}: at least one value is required`);
  return {
    meter_reference: meter,
    customer_reference: String(customer),
    // Solvimon drops a reference it has seen: pass your own to make a retried trackEvent() safe too.
    reference: reference ? String(reference) : `evt-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    timestamp: eventTime(timestamp),
    meter_properties: Object.entries(properties || {}).filter(([, v]) => v !== undefined && v !== null)
      .map(([ref, v]) => ({ reference: ref, value: String(v) })),
    meter_values: meterValues,
  };
}

export class SolvimonUsage {
  /**
   * @param {object} o
   * @param {string} o.apiKey            Solvimon API key (server side only, never in a browser)
   * @param {"live"|"test"} o.environment which Solvimon environment the key belongs to
   */
  constructor({ apiKey, environment, baseUrl, defaultCustomer, flushAt = 50, flushIntervalMs = 1000,
    maxRetries = 5, createCustomer = false, meter, eventMeters, store, retryStoredMs = 60000,
    rejectedStore, retryRejectedMs = 600000,
    fetch: fetchImpl = globalThis.fetch, sleep: sleepImpl = sleep,
    onError = (e) => console.warn("[solvimon]", e.message),
    onMeterChange = (message) => console.info("[solvimon]", message) } = {}) {
    if (!apiKey) throw new Error("SolvimonUsage: apiKey is required");
    if (!baseUrl && !HOSTS[environment]) throw new Error('SolvimonUsage: environment must be "live" or "test"');
    Object.assign(this, { apiKey, defaultCustomer, flushAt, flushIntervalMs, maxRetries, createCustomer, fetchImpl, onError });
    this.sleep = sleepImpl;
    this.base = baseUrl || HOSTS[environment];
    this.url = `${this.base}/events/ingest-list`;
    this.customersUrl = `${this.base}/customers`;
    this.meter = resolveMeter(meter); // throws on a bad meter option: a setup mistake, not a runtime one
    this.onMeterChange = onMeterChange;
    this.keeper = this.meter.managed ? null : this.#newKeeper(this.meter);
    // trackEvent's meters: create them, their properties and values (setup), and extend ENUM lists (autoEnum) only
    // when asked; a typo in a meter reference should not become a new meter.
    this.eventMeters = { setup: eventMeters?.setup ?? false, autoEnum: eventMeters?.autoEnum ?? false };
    this.keepers = new Map(this.keeper ? [[this.meter.reference, this.keeper]] : []); // meter reference -> MeterKeeper
    this.created = new Map(); // customer reference -> Promise<boolean>
    this.queue = [];
    this.sending = Promise.resolve();
    this.timer = null;
    // A durable buffer (see store.js) for batches Solvimon could not take: resend what an earlier run left behind.
    this.store = store;
    this.retryStoredMs = retryStoredMs;
    this.storeTimer = null;
    this.draining = false;
    this.kept = false;
    if (store) {
      for (const m of ["save", "list", "remove"]) {
        if (typeof store[m] !== "function") throw new Error(`SolvimonUsage: store.${m} must be a function`);
      }
      this.resendStored();
    }
    // Events Solvimon refused (an unknown customer, a model the meter doesn't list yet, a missing meter) wait here and
    // are sent again every retryRejectedMs: once the cause is fixed they are billed after all, with their own
    // references, so nothing is billed twice. false drops them after onError, as before 0.13.0.
    this.rejectedStore = rejectedStore === false ? undefined : rejectedStore ?? store?.rejected
      ?? memoryStore(10000, (events) => this.onError(Object.assign(
        new Error(`Solvimon: ${events.length} refused events dropped: more than 10000 wait in memory`), { events })));
    if (this.rejectedStore) {
      for (const m of ["save", "list", "remove"]) {
        if (typeof this.rejectedStore[m] !== "function") throw new Error(`SolvimonUsage: rejectedStore.${m} must be a function`);
      }
    }
    this.retryRejectedMs = retryRejectedMs;
    this.rejectedTimer = null;
    this.resending = false;
    this.refusedCount = 0;
    this.models = undefined; // the managed meter's llm_model list, read when Solvimon refuses a model
    this.modelsAt = 0;
    // A rejected store that outlives the process: what an earlier run left is sent again on the timer.
    if (this.rejectedStore && (rejectedStore || store?.rejected)) {
      Promise.resolve().then(() => this.rejectedStore.list())
        .then((b) => { if (b?.length) this.#startRejectedTimer(); }, () => {});
    }
  }

  /**
   * Queue the usage of one response. Never throws. Returns the number of events queued.
   * options.api says which API the response comes from: "openrouter" (default), "openai",
   * "openai-responses", "anthropic", "gemini", "mistral" or "bedrock".
   */
  track(response, { customer, tier, api, provider, model, properties, gateway, databricks, snowflake, requested, reference } = {}) {
    try {
      customer = customer ?? context.getStore() ?? this.defaultCustomer;
      const out = responseToEvents(response, { customer, tier, api, provider, model, gateway, databricks, snowflake, requested, reference });
      if (out.warning) this.onError(new Error(`${response?.id || response?.responseId || "response"}: ${out.warning}`));
      return this.#enqueue(out.events, customer, response, properties);
    } catch (e) {
      this.onError(e);
      return 0;
    }
  }

  /**
   * Queue one generation (from toGeneration or logToGeneration) as events. Never throws. Returns the number
   * of events queued. backfillCloudflare uses this; response is passed to a custom meter's extra properties.
   */
  trackGeneration(generation, { customer, properties, response } = {}) {
    try {
      customer = customer ?? context.getStore() ?? this.defaultCustomer;
      if (!customer) {
        this.onError(new Error(`${generation?.reference || "generation"}: no customer`));
        return 0;
      }
      return this.#enqueue(generationToEvents(generation, { customer }), customer, response, properties);
    } catch (e) {
      this.onError(e);
      return 0;
    }
  }

  /**
   * Queue one usage event for any meter of the platform: API calls, storage, seats, minutes, anything.
   * Goes through the same batches, retries and store as track(). Never throws: a bad event goes to onError.
   * Returns the number of events queued (1 or 0).
   */
  trackEvent({ meter, customer, properties, values, reference, timestamp } = {}) {
    try {
      customer = customer ?? context.getStore() ?? this.defaultCustomer;
      const event = toEvent({ meter, customer, properties, values, reference, timestamp });
      return this.#push([event]);
    } catch (e) {
      this.onError(e);
      return 0;
    }
  }

  #newKeeper(meter) {
    return new MeterKeeper(meter, (method, path, body) => this.#call(method, path, body), (e) => this.onError(e), this.onMeterChange);
  }

  // The keeper for a meter, or undefined when the SDK may not change it.
  #keeperFor(reference) {
    if (!reference || reference === MANAGED.reference) return undefined;
    if (!this.keepers.has(reference)) {
      const { setup, autoEnum } = this.eventMeters;
      this.keepers.set(reference, setup || autoEnum
        ? this.#newKeeper({ reference, managed: false, properties: {}, values: {}, setup, autoEnum }) : undefined);
    }
    return this.keepers.get(reference);
  }

  #enqueue(events, customer, response, properties) {
    if (!events.length) return 0;
    if (!this.meter.managed) {
      const p = Object.fromEntries(events[0].meter_properties.map((x) => [x.reference, x.value]));
      const info = { customer, provider: p.llm_provider, model: p.llm_model, serviceTier: p.llm_service_tier, response };
      events = toMeter(events, this.meter, { ...extraFor(this.meter, info), ...properties });
    }
    return this.#push(events);
  }

  #push(events) {
    this.queue.push(...events);
    if (this.queue.length >= this.flushAt) this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushIntervalMs);
      this.timer.unref?.(); // never keep the process alive just for usage
    }
    return events.length;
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
    // Solvimon's ingest takes at most 50 events per request; a larger one is refused whole (400).
    // With a store each chunk is saved before it is sent and removed once Solvimon took it (or refused it for good),
    // as Solvimon's ingestion guide advises: a crash or an outage in between leaves it in the store, not lost.
    let down; // the error of the first chunk Solvimon could not take after its retries
    let kept = 0;
    let sent = false;
    for (let i = 0; i < batch.length; i += MAX_BATCH) {
      const chunk = batch.slice(i, i + MAX_BATCH);
      const id = await this.#save(chunk);
      // Solvimon is down: don't spend the retries again on every other chunk of this flush, nor on every flush while
      // something already waits in the store (one try then; the store's own resend takes it from there).
      const r = down ? { down: true } : await this.#sendChunk(chunk, this.kept ? 0 : this.maxRetries);
      if (r.down) {
        down ??= r.message;
        if (id === undefined) this.onError(Object.assign(new Error(down), { events: chunk }));
        else kept += chunk.length;
        continue;
      }
      sent = true;
      if (id !== undefined) await this.#forget(id);
    }
    if (kept) {
      this.onError(Object.assign(new Error(`${down}; ${kept} events stay in the store and are sent again when Solvimon answers`),
        { stored: true, count: kept }));
      this.#startStoreTimer();
    } else if (sent && this.kept) await this.#drain(); // Solvimon answers again: send what was kept
  }

  // Save a chunk to the store before sending it. Resolves its id, or undefined without a store or when saving failed
  // (the chunk is still sent; only the protection is missing).
  async #save(chunk) {
    if (!this.store) return undefined;
    try {
      const id = await this.store.save(chunk);
      if (id === undefined || id === null) throw new Error("store.save returned no id");
      return id;
    } catch (e) {
      this.onError(new Error(`Solvimon store could not save ${chunk.length} events: ${e.message}`));
      return undefined;
    }
  }

  async #forget(id) {
    try {
      await this.store.remove(id);
    } catch (e) {
      this.onError(new Error(`Solvimon store could not remove ${id}: ${e.message}`));
    }
  }

  #startStoreTimer() {
    this.kept = true; // something waits in the store
    if (this.storeTimer || !this.retryStoredMs) return;
    this.storeTimer = setInterval(() => this.resendStored(), this.retryStoredMs);
    this.storeTimer.unref?.(); // never keep the process alive just for usage
  }

  #stopStoreTimer() {
    this.kept = false;
    clearInterval(this.storeTimer);
    this.storeTimer = null;
  }

  /**
   * Send the batches the store kept, oldest first, once each: stops at the first one Solvimon still can't take.
   * Runs by itself at start, every retryStoredMs while something is kept, and after a send succeeds. Resolves to
   * the number of events sent.
   */
  resendStored() {
    if (!this.store) return Promise.resolve(0);
    let n = 0;
    this.sending = this.sending.then(async () => { n = await this.#drain(); });
    return this.sending.then(() => n);
  }

  async #drain() {
    if (!this.store || this.draining) return 0;
    this.draining = true;
    let sent = 0;
    try {
      for (const { id, events } of await this.store.list()) {
        for (let i = 0; i < events.length; i += MAX_BATCH) {
          const r = await this.#sendChunk(events.slice(i, i + MAX_BATCH), 0);
          if (r.down) { // still down: keep this batch (a resent part is stored once: fixed references) and the rest
            this.#startStoreTimer();
            return sent;
          }
        }
        await this.store.remove(id);
        sent += events.length;
      }
      this.#stopStoreTimer();
    } catch (e) {
      this.onError(new Error(`Solvimon store: ${e.message}`));
      this.#startStoreTimer();
    } finally {
      this.draining = false;
    }
    return sent;
  }

  // Solvimon checks a whole request before it stores anything, so one bad event (an unknown customer, a property
  // value that is not in the meter's list) refuses all of them. The error names the event (meter_datas.<n>):
  // drop just that one, or for an unknown customer create it first when createCustomer is set, and resend the rest.
  // Resolves { down: true, message, chunk } when Solvimon stays unreachable (network error, 429, 5xx) after
  // `retries` retries; otherwise {} once the chunk is stored or what Solvimon refused for good went to onError.
  async #sendChunk(chunk, retries = this.maxRetries, quiet = false) {
    let attempt = 0;
    let relearned = false; // the meter's model list was read for this chunk
    const resent = new Set(); // customers created for this chunk: resent once, never in a loop
    const fixed = new Map(); // meter problems fixed for this chunk -> times, so a fix never loops
    while (chunk.length) {
      let status = 0, text = "", requestId;
      try {
        const res = await this.fetchImpl(this.url, {
          method: "POST",
          headers: { "X-API-KEY": this.apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ meter_datas: chunk }),
        });
        status = res.status;
        if (res.ok) return {};
        requestId = res.headers?.get?.("x-request-id") || undefined;
        text = await res.text();
      } catch (e) {
        text = e.message; // network error: retry
      }
      const retryable = status === 0 || status === 429 || status >= 500;
      if (retryable && attempt < retries) {
        await this.sleep(Math.min(500 * 2 ** attempt++, 15000));
        continue;
      }
      // Solvimon asks for the response's X-Request-Id with every error report: it finds the request in their logs.
      const message = `Solvimon ${status || "network error"}${requestId ? ` (X-Request-Id ${requestId})` : ""}: ${text.slice(0, 300)}`;
      if (retryable) return { down: true, message, chunk };
      // A meter missing what the events need: create or extend it when the SDK may (a custom meter, or trackEvent's
      // with eventMeters), then send again. Otherwise drop the events it is about, and only those.
      const problem = meterProblem(status, parse(text), chunk);
      const keeper = problem && this.#keeperFor(problem.meter);
      if (problem && (keeper || problem.kind === "meter")) {
        const key = `${problem.meter}:${problem.kind}:${problem.reference ?? ""}:${problem.value ?? ""}`;
        const times = fixed.get(key) ?? 0;
        // A change reaches ingest about a second later (a new list value: 0.8 s on the test API): wait 1 s after
        // making it, then 1, 2 and 4 s while ingest still refuses, before giving up.
        if (keeper && times < 4 && (times > 0 || (await keeper.fix(problem, chunk)))) {
          fixed.set(key, times + 1);
          await this.sleep(1000 * 2 ** Math.max(0, times - 1));
          continue;
        }
        await this.#refuse(message, chunk.filter((e) => hasProblem(e, problem)), quiet);
        chunk = chunk.filter((e) => !hasProblem(e, problem));
        continue;
      }
      const bad = retryable ? undefined : badEvent(text, chunk.length);
      if (bad === undefined) {
        await this.#refuse(message, chunk, quiet);
        return {};
      }
      const customer = chunk[bad].customer_reference;
      if (unknownCustomer(status, text) && customer && !resent.has(customer) && (await this.#ensureCustomer(customer))) {
        resent.add(customer);
        continue;
      }
      // Every event of an unknown customer, or with the same refused property value (a model the meter doesn't list
      // yet), fails the same way: drop them together rather than one per request.
      const refused = refusedProperty(text, chunk[bad]);
      // The managed meter doesn't list this model: Solvimon may have added it to the rate cards under a name this
      // release doesn't know ("claude-opus-6" for "claude-opus-6-20270101"). Read the meter's list, rename, resend.
      if (refused?.reference === MANAGED.properties.model && chunk[bad].meter_reference === MANAGED.reference && !relearned) {
        relearned = true;
        const renamed = await this.#renameModels(chunk);
        if (renamed) {
          chunk = renamed;
          continue;
        }
      }
      const drop = unknownCustomer(status, text) ? (e) => e.customer_reference === customer
        : refused ? (e) => e.meter_properties?.some((p) => p.reference === refused.reference && p.value === refused.value)
        : (_, j) => j === bad;
      await this.#refuse(message, chunk.filter(drop), quiet);
      chunk = chunk.filter((e, j) => !drop(e, j));
    }
    return {};
  }

  // Events Solvimon refused for good: keep them in the rejected store to send again later, and tell onError (unless
  // quiet: a resend of events it was told about already).
  async #refuse(message, events, quiet) {
    if (!events.length) return;
    this.refusedCount += events.length;
    let kept = false;
    if (this.rejectedStore) {
      try {
        for (let i = 0; i < events.length; i += MAX_BATCH) await this.rejectedStore.save(events.slice(i, i + MAX_BATCH));
        kept = true;
        this.#startRejectedTimer();
      } catch (e) {
        this.onError(new Error(`Solvimon rejected store could not save ${events.length} events: ${e.message}`));
      }
    }
    if (quiet && kept) return;
    this.onError(Object.assign(new Error(kept
      ? `${message}; the ${events.length} events wait in the rejected store and are sent again later` : message),
    { events, rejected: kept }));
  }

  // The managed meter's llm_model list, read at most once a minute; undefined when the key may not read it.
  async #modelList() {
    if (Date.now() - this.modelsAt < 60000) return this.models;
    this.modelsAt = Date.now();
    try {
      const r = await this.#call("GET", `meter-properties/${encodeURIComponent(MANAGED.properties.model)}`);
      if (r.status === 200 && Array.isArray(r.json.enum_values)) {
        this.models = new Set(r.json.enum_values);
        learnModels(r.json.enum_values);
      }
    } catch {
      // no list: the events are refused as before
    }
    return this.models;
  }

  // The chunk with each managed-meter model the meter doesn't list renamed to one it does, or undefined when none is.
  async #renameModels(chunk) {
    const list = await this.#modelList();
    if (!list) return undefined;
    let changed = false;
    const out = chunk.map((e) => {
      if (e.meter_reference !== MANAGED.reference) return e;
      const model = e.meter_properties?.find((p) => p.reference === MANAGED.properties.model);
      if (!model || list.has(model.value)) return e;
      const provider = e.meter_properties.find((p) => p.reference === MANAGED.properties.provider)?.value ?? "";
      const name = resolveModel(`${provider}/${model.value}`).model;
      if (!name || name === model.value || !list.has(name)) return e;
      changed = true;
      return { ...e, meter_properties: e.meter_properties.map((p) => (p === model ? { ...p, value: name } : p)) };
    });
    return changed ? out : undefined;
  }

  #startRejectedTimer() {
    if (this.rejectedTimer || !this.retryRejectedMs) return;
    this.rejectedTimer = setInterval(() => this.resendRejected(), this.retryRejectedMs);
    this.rejectedTimer.unref?.(); // never keep the process alive just for usage
  }

  #stopRejectedTimer() {
    clearInterval(this.rejectedTimer);
    this.rejectedTimer = null;
  }

  /**
   * Send the events Solvimon refused again, once each: what it takes now is billed, what it still refuses waits for
   * the next try (without telling onError again). Runs by itself every retryRejectedMs while something waits.
   * Resolves to the number of events Solvimon took.
   */
  resendRejected() {
    if (!this.rejectedStore) return Promise.resolve(0);
    let n = 0;
    this.sending = this.sending.then(async () => { n = await this.#resendRejected(); });
    return this.sending.then(() => n);
  }

  async #resendRejected() {
    if (this.resending) return 0;
    this.resending = true;
    let taken = 0;
    try {
      const batches = await this.rejectedStore.list();
      for (const { id, events } of batches) {
        const managed = events.some((e) => e.meter_reference === MANAGED.reference);
        const chunk = (managed && (await this.#renameModels(events))) || events;
        const before = this.refusedCount;
        for (let i = 0; i < chunk.length; i += MAX_BATCH) {
          const r = await this.#sendChunk(chunk.slice(i, i + MAX_BATCH), 0, true);
          if (r.down) return taken; // Solvimon is down: this batch and the rest wait for the next try
        }
        await this.rejectedStore.remove(id);
        taken += events.length - (this.refusedCount - before);
      }
      if (!(await this.rejectedStore.list()).length) this.#stopRejectedTimer();
    } catch (e) {
      this.onError(new Error(`Solvimon rejected store: ${e.message}`));
    } finally {
      this.resending = false;
    }
    return taken;
  }

  /** The events that wait in the rejected store. */
  async rejected() {
    if (!this.rejectedStore) return [];
    return (await this.rejectedStore.list()).flatMap((b) => b.events);
  }

  /** Forget every refused event that waits. Resolves to the number forgotten. */
  async clearRejected() {
    if (!this.rejectedStore) return 0;
    let n = 0;
    for (const { id, events } of await this.rejectedStore.list()) {
      await this.rejectedStore.remove(id);
      n += events.length;
    }
    this.#stopRejectedTimer();
    return n;
  }

  // A call to the Solvimon API besides ingest: {status, json, text}. Throws only on a network error.
  async #call(method, path, body) {
    const res = await this.fetchImpl(`${this.base}/${path}`, {
      method,
      headers: { "X-API-KEY": this.apiKey, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: parse(text), text };
  }

  // Create a customer the API does not know, once per reference for the life of this instance. Resolves true when
  // its events can be sent again.
  #ensureCustomer(reference) {
    if (!this.createCustomer) return Promise.resolve(false);
    if (!this.created.has(reference)) this.created.set(reference, this.#createCustomer(reference));
    return this.created.get(reference);
  }

  async #createCustomer(reference) {
    try {
      let customer = newCustomer(reference);
      if (this.createCustomer !== true) {
        const body = await this.createCustomer(reference);
        if (body === true) return true; // the function created it itself
        if (!body) return false; // the function said no: drop the events
        customer = { ...CREATED, ...body, reference };
      }
      const res = await this.fetchImpl(this.customersUrl, {
        method: "POST",
        headers: { "X-API-KEY": this.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(customer),
      });
      if (res.ok) return true;
      const text = await res.text();
      // Created meanwhile by another process: its events can go now. The API answers 400, field "reference",
      // "reference already in use" (test API, 2026-12-19).
      if (referenceTaken(res.status, text)) return true;
      this.onError(new Error(`Solvimon could not create customer ${reference}: ${res.status} ${text.slice(0, 300)}`));
      return false;
    } catch (e) {
      this.onError(new Error(`Solvimon could not create customer ${reference}: ${e.message}`));
      return false;
    }
  }

  /** Flush and stop the timers. What Solvimon could not take stays in the store for the next start. */
  async shutdown() {
    await this.flush();
    this.#stopStoreTimer();
    this.#stopRejectedTimer();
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
// one, so .withResponse() and .asResponse() keep working; fn also gets the HTTP response, for its headers.
function after(promise, fn) {
  if (promise && typeof promise._thenUnwrap === "function") return promise._thenUnwrap((data, props) => fn(data, props?.response));
  return Promise.resolve(promise).then((data) => fn(data, undefined));
}

// Request headers (a plain object, a Headers or an array of pairs) as a plain object.
function plainHeaders(h) {
  if (!h) return {};
  if (Array.isArray(h)) return Object.fromEntries(h);
  if (typeof h.forEach === "function" && typeof h.get === "function") { const o = {}; h.forEach((v, k) => { o[k] = v; }); return o; }
  return { ...h };
}
const headerOf = (h, name) => { const o = plainHeaders(h); const k = Object.keys(o).find((x) => x.toLowerCase() === name); return k && o[k]; };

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

// Cloudflare AI Gateway providers whose upstream takes stream_options.include_usage.
const STREAM_USAGE_GATEWAY = new Set(["openai", "azure-openai", "openrouter"]);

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
  // Cloudflare AI Gateway: detected from the base URL; gateway: "cloudflare" for a custom domain, false to ignore.
  const gateway = options.gateway === false ? undefined
    : cloudflareGateway(client.baseURL) ?? (options.gateway === "cloudflare" ? {} : undefined);
  // Databricks Model Serving: detected from the base URL; gateway: "databricks" for a custom domain.
  const databricks = options.gateway === false || gateway ? undefined
    : databricksWorkspace(client.baseURL) ?? (options.gateway === "databricks" ? {} : undefined);
  // Snowflake Cortex (its OpenAI-compatible endpoint): detected from the base URL; gateway: "snowflake" otherwise.
  const snowflake = options.gateway === false || gateway || databricks ? undefined
    : snowflakeAccount(client.baseURL) ?? (options.gateway === "snowflake" ? {} : undefined);

  // stream_options.include_usage makes an OpenAI-style stream end with a usage chunk. Only add it where the endpoint
  // is known to take it: a stricter OpenAI-compatible API (Mistral's refuses unknown fields) would fail the caller's
  // request. streamUsage: true adds it anyway, false never.
  const streamUsage = options.streamUsage ?? (api === "openrouter" || hostProvider === "openai" || Boolean(databricks || snowflake)
    || (gateway ? STREAM_USAGE_GATEWAY.has(gateway.provider) : false));
  const withStreamUsage = (params) => (streamUsage && params.stream_options?.include_usage === undefined
    ? { ...params, stream_options: { ...params.stream_options, include_usage: true } } : params);
  const noUsage = (what) => usage.onError(new Error(`${what}: the stream ended without usage, so nothing was sent to Solvimon. `
    + (streamUsage ? "It was stopped early, or the endpoint ignored stream_options." : "Set streamUsage: true if this endpoint supports stream_options.include_usage.")));

  const customerOf = (params, fromRequest) =>
    (typeof options.customer === "function" ? options.customer(params) : options.customer) ??
    context.getStore() ?? fromRequest ?? undefined;
  const track = (res, a, params, ctx, response) => {
    if (gateway) {
      // A cache hit never reached the provider: nothing to bill. Otherwise the events are named after the
      // gateway's log id, as backfillCloudflare names them.
      const { logId, cached } = gatewayResponse(response?.headers);
      if (cached) return res;
      ctx = { ...ctx, gateway, requested: params?.model, ...(logId ? { reference: `cf-${logId}` } : {}) };
    }
    if (databricks) {
      // Named after Databricks' request id, which system.serving.endpoint_usage keeps as databricks_request_id.
      const id = headerOf(response?.headers, "x-request-id");
      ctx = { ...ctx, databricks, requested: params?.model, ...(id ? { reference: `dbx-${id}` } : {}) };
    }
    if (snowflake) {
      // Named after Snowflake's request id, which CORTEX_REST_API_USAGE_HISTORY keeps as REQUEST_ID.
      const id = headerOf(response?.headers, "x-snowflake-request-id");
      ctx = { ...ctx, snowflake, requested: params?.model, ...(id ? { reference: `sf-${id}` } : {}) };
    }
    usage.track(res, { api: a, provider, tier: TIER_OF(params), model: options.model, ...ctx });
    return res;
  };
  // Through a gateway, tell its logs whose call this is (cf-aig-metadata), so backfillCloudflare can bill it.
  const withMeta = (reqOptions, customer) => {
    if (!gateway || options.gatewayMetadata === false) return reqOptions;
    const own = plainHeaders(reqOptions?.headers);
    const value = metadataHeader(customer ?? usage.defaultCustomer,
      headerOf(own, "cf-aig-metadata") ?? headerOf(client._options?.defaultHeaders, "cf-aig-metadata"));
    if (!value) return reqOptions;
    for (const k of Object.keys(own)) if (k.toLowerCase() === "cf-aig-metadata") delete own[k];
    return { ...reqOptions, headers: { ...own, "cf-aig-metadata": value } };
  };

  // Through Databricks, tag the request (usage_context) with the customer and endpoint, so backfillDatabricks can bill it.
  const tag = (params, customer) => {
    if (!databricks || options.gatewayMetadata === false) return params;
    const c = customer ?? usage.defaultCustomer;
    const ctx = { ...params.usage_context, [DATABRICKS_ENDPOINT_KEY]: String(params.model ?? "") };
    if (c !== undefined && c !== null && c !== "") ctx[CUSTOMER_KEY] = String(c);
    return { ...params, usage_context: ctx };
  };

  const tree = { solvimon: usage };

  if (api === "openrouter" || api === "openai") {
    const chat = client.chat?.completions;
    if (chat?.create) {
      tree.chat = { completions: {
        create(params = {}, reqOptions) {
          const customer = customerOf(params, params.user ?? params.safety_identifier);
          params = tag(params, customer);
          if (params.stream) {
            params = withStreamUsage(params);
            return after(chat.create(params, withMeta(reqOptions, customer)), (stream, response) => {
              let last = null;
              return wrapStream(stream, (c) => { if (c?.usage) last = c; },
                () => (last ? track(last, api, params, { customer }, response) : noUsage(`chat.completions ${params.model}`)));
            });
          }
          return after(chat.create(params, withMeta(reqOptions, customer)), (res, response) => track(res, api, params, { customer }, response));
        },
      } };
    }
    const responses = client.responses;
    if (responses?.create) {
      tree.responses = {
        create(params = {}, reqOptions) {
          const customer = customerOf(params, params.user ?? params.safety_identifier);
          params = tag(params, customer);
          // Through OpenRouter the model is "author/model", which names its provider.
          const ctx = { customer };
          if (params.stream) {
            return after(responses.create(params, withMeta(reqOptions, customer)), (stream, response) => {
              let final = null;
              return wrapStream(stream, (e) => { if (e?.response?.usage) final = e.response; },
                () => final && track(final, "openai-responses", params, ctx, response));
            });
          }
          return after(responses.create(params, withMeta(reqOptions, customer)), (res, response) => track(res, "openai-responses", params, ctx, response));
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
          return after(messages.create(params, withMeta(reqOptions, customer)), (stream, response) => {
            let msg = null;
            return wrapStream(stream, (e) => {
              if (e?.type === "message_start") msg = { ...e.message, usage: { ...e.message?.usage } };
              else if (e?.type === "message_delta" && msg && e.usage) {
                for (const [k, v] of Object.entries(e.usage)) if (v !== null && v !== undefined) msg.usage[k] = v;
              }
            }, () => msg && track(msg, "anthropic", params, { customer }, response));
          });
        }
        return after(messages.create(params, withMeta(reqOptions, customer)), (res, response) => track(res, "anthropic", params, { customer }, response));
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
