# @solvimon/llm-metering

Bill your customers for the LLM tokens they use, priced by Solvimon's managed LLM rate cards. Wrap your
LLM client once; after each call the SDK reads the usage the provider returns and sends token counts to
Solvimon in the background. Prompts and completions never leave your app.

Works with OpenRouter, OpenAI (also Azure and OpenAI-compatible endpoints), Anthropic, Gemini, Mistral and
Bedrock, in TypeScript/JavaScript and [Python](python/README.md).

The same client also sends usage for any other meter, such as API calls, storage or seats: see
[Other usage](#other-usage-trackevent).

```bash
npm install github:Solvimon/solvimon-llm-metering-sdk
```

The package installs from this repository (it isn't on npm). Import it as `@solvimon/llm-metering` (before 0.9.0 it was called `@solvimon/llm-usage`, and before 0.3.0 `@solvimon/openrouter`). To pin a version, add a commit or tag: `github:Solvimon/solvimon-llm-metering-sdk#<commit>`.

```ts
import OpenAI from "openai";
import { withSolvimon } from "@solvimon/llm-metering";

const client = withSolvimon(
  new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey: process.env.OPENROUTER_API_KEY }),
  { apiKey: process.env.SOLVIMON_API_KEY, environment: "live" }, // or "test"
);

const res = await client.chat.completions.create({
  model: "anthropic/claude-sonnet-5.5",
  messages,
  user: account.id, // the customer's reference in Solvimon
});
```

Streaming works the same way. For OpenAI-style streams the SDK asks for usage in the last chunk and sends
it when the stream ends.

## Providers

`withSolvimon` recognises the client and wraps the calls that use tokens. Your code and the client's types
stay the same.

| Client | Calls tracked | Customer from the request |
|---|---|---|
| `openai` pointed at OpenRouter | `chat.completions.create`, `responses.create` | `user` / `safety_identifier` |
| `openai` (OpenAI, Azure OpenAI) | `chat.completions.create`, `responses.create` | `user` / `safety_identifier` |
| `openai` pointed at another provider's OpenAI-compatible endpoint | `chat.completions.create` | `user` / `safety_identifier` (Mistral refuses `user`: use `withCustomer`) |
| `openai` pointed at Snowflake Cortex (`/api/v2/cortex/v1`) | `chat.completions.create` | `user` / `safety_identifier` |
| `openai` pointed at Databricks Model Serving | `chat.completions.create`, `responses.create` | `user` / `safety_identifier` |
| `@anthropic-ai/sdk` | `messages.create`, `messages.stream` | `metadata.user_id` |
| `@google/genai` | `models.generateContent`, `models.generateContentStream` | none: use `withCustomer` |
| `@mistralai/mistralai` | `chat.complete`, `chat.stream` | none: use `withCustomer` |
| `@aws-sdk/client-bedrock-runtime` | `ConverseCommand`, `ConverseStreamCommand` | none: use `withCustomer` |

```ts
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { withSolvimon, withCustomer } from "@solvimon/llm-metering";

const solvimon = { apiKey: process.env.SOLVIMON_API_KEY, environment: "live" };
const anthropic = withSolvimon(new Anthropic(), solvimon);
const gemini = withSolvimon(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }), solvimon);
const bedrock = withSolvimon(new BedrockRuntimeClient({ region: "us-east-1" }), solvimon);

await anthropic.messages.create({ model: "claude-sonnet-5-5", max_tokens: 1024, messages, metadata: { user_id: account.id } });
await withCustomer(account.id, () => gemini.models.generateContent({ model: "gemini-3.5-flash", contents }));
```

To share one queue between clients, create a `SolvimonUsage` and pass it as `{ usage }`.

**OpenAI-compatible endpoints.** The provider comes from the client's base URL: OpenAI, Azure, xAI,
DeepSeek, Mistral, Google, Anthropic, Alibaba (DashScope), Moonshot, Z.ai, MiniMax, Cohere and Perplexity
are recognised. For any other host, pass `provider` (the rate card's provider, e.g. `"deepseek"`), or use
model names like `"deepseek/deepseek-chat"`.
Mistral's endpoint refuses `user`: set the customer with `withCustomer`.

**Models.** The model the provider answered with is matched to the rate card: dated names such as
`claude-sonnet-5-5-20261001` or `gpt-5.5-2026-11-20` count as `claude-sonnet-5-5` and `gpt-5.5`, and Mistral's
`-latest` names count as the dated model they point to (`ministral-3b-latest` is `ministral-3b-2512`). The
meter's `llm_provider` and `llm_model` are lists, so Solvimon refuses usage for a model it doesn't list yet. The SDK
still sends a model it doesn't know itself (the meter may already list it) and `onError` gets a warning. If Solvimon
refuses it, those events are dropped and passed to `onError`: send them again once the model is on the meter. On Bedrock the model comes from
`modelId` (a model id, a foundation-model ARN or a cross-region inference profile). An application inference
profile ARN doesn't name its model: pass `model: "anthropic/claude-sonnet-5-5"`. Bedrock usage is billed on
the card of the model's maker.

**Not tracked.** Embeddings, image, audio and realtime calls, batch jobs, and these helpers, which call the
API without going through the wrapped method: OpenAI's `chat.completions.stream()` / `responses.stream()` /
`.parse()` helpers, and `@google/genai` chats. Use `create` with `stream: true` instead, or call
`client.solvimon.track(response, { api })` yourself.

## Cloudflare AI Gateway

Point the client at the gateway as usual: `https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/{provider}`,
its `/compat` endpoint, or the REST API on `api.cloudflare.com/client/v4/accounts/{account}/ai/v1`. The wrapper
recognises these base URLs (pass `gateway: "cloudflare"` for a gateway on a custom domain) and then:

- names each call's events after the gateway's log id, `cf-<log id>-<token type>`, from the `cf-aig-log-id` header;
- skips cache hits (`cf-aig-cache-status: HIT`): the provider was never called;
- adds the customer to the request's `cf-aig-metadata` as `solvimon_customer`, next to any metadata you set
  (`gatewayMetadata: false` to leave it alone);
- finds the model's maker from the gateway's names: `google-ai-studio` and `google-vertex-ai` are Google, `grok`
  is xAI, `azure-openai` is OpenAI, and for Workers AI and other hosts it is the model's own prefix
  (`@cf/openai/gpt-oss-20b` is billed on the OpenAI card).

```ts
const openai = withSolvimon(new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  baseURL: `https://gateway.ai.cloudflare.com/v1/${ACCOUNT_ID}/${GATEWAY_ID}/openai`,
}), solvimon);
```

**Backfill.** `backfillCloudflare` reads the gateway's logs and queues every successful, uncached call. It names
events the same way, so a call already tracked live is billed once. Use it to load usage from before you added
the SDK, or run it on a schedule to catch calls made by code that doesn't use the wrapper.

```ts
import { SolvimonUsage, backfillCloudflare } from "@solvimon/llm-metering";

const usage = new SolvimonUsage({ apiKey: process.env.SOLVIMON_API_KEY, environment: "live" });
const { cursor, tracked } = await backfillCloudflare({
  accountId: ACCOUNT_ID, gatewayId: GATEWAY_ID,
  apiToken: process.env.CLOUDFLARE_API_TOKEN, // a token with AI Gateway Read
  usage, since: lastCursor ?? "2026-12-01T00:00:00Z",
});
// keep cursor: the next run passes it as since
```

- The customer comes from the log's `solvimon_customer` metadata (set by the wrapper, or by you in
  `cf-aig-metadata`), else the `customer` option (a string or a function of the log entry), else
  `defaultCustomer`. Logs with none are counted in `skipped.noCustomer`.
- With `bodies: true` (the default) it reads each stored response, so tokens split exactly as the live
  wrapper splits them (reasoning, cache reads and writes). Without a stored body (logging of payloads off,
  or a stream) it uses the log's own counts, which can put reasoning tokens under Output.
- It stops 5 minutes before now (`settleMs`), because a log lands after the call ends.
- Cloudflare keeps logs as long as the gateway's log settings allow: backfill before they are deleted.

## Databricks Model Serving

Point the `openai` client at the workspace's serving endpoints, `https://<workspace>/serving-endpoints`, and use
the endpoint name as the model. The wrapper recognises Databricks hosts (`*.cloud.databricks.com`,
`*.azuredatabricks.net`, `*.gcp.databricks.com`; pass `gateway: "databricks"` for another domain) and then:

- names each call's events after Databricks' request id, `dbx-<x-request-id>-<token type>`: the same id the
  workspace keeps as `databricks_request_id` in `system.serving.endpoint_usage`;
- finds the model from the endpoint name: `databricks-gpt-5-4-nano` is billed as openai/gpt-5.4-nano,
  `databricks-meta-llama-3-3-70b-instruct` as meta, `databricks-qwen3-next-80b-a3b-instruct` as alibaba, and so on.
  For your own endpoints pass `model: "maker/model"`;
- adds `solvimon_customer` and `solvimon_endpoint` to the request's `usage_context`, next to any you set
  (`gatewayMetadata: false` to leave it alone).

```ts
const db = withSolvimon(new OpenAI({
  apiKey: process.env.DATABRICKS_TOKEN,
  baseURL: "https://dbc-1234.cloud.databricks.com/serving-endpoints",
}), solvimon);
await db.chat.completions.create({ model: "databricks-gpt-5-4-nano", messages, user: "acme" });
```

**Backfill.** `backfillDatabricks` reads `system.serving.endpoint_usage` through a SQL warehouse and queues every
successful call under the same references, so a call already tracked live is billed once.

```ts
import { SolvimonUsage, backfillDatabricks } from "@solvimon/llm-metering";

const { cursor, tracked, skipped } = await backfillDatabricks({
  host: "https://dbc-1234.cloud.databricks.com",
  token: process.env.DATABRICKS_TOKEN, // sql scope, and SELECT on system.serving
  warehouseId: WAREHOUSE_ID,
  usage, since: lastCursor ?? "2026-12-01T00:00:00Z",
});
```

- Usage tracking must be on for the endpoint (Serving → endpoint → AI Gateway → Usage tracking); it is on by
  default for the pay-per-token foundation model endpoints.
- The endpoint comes from `system.serving.served_entities`, else the wrapper's `solvimon_endpoint`, else the
  `endpoints` option (`{ "<served_entity_id>": "<endpoint or maker/model>" }`). Rows with none are counted in
  `skipped.unmapped` and reported to `onError`.
- The customer comes from the row's `usage_context.solvimon_customer`, else `customer` (a string or a function of
  the row), else `defaultCustomer`.
- The table only has input and output counts: cached input is billed as Input and reasoning as Output. Calls
  tracked live keep their exact split, because Solvimon keeps the first event with a reference. That is why the
  backfill stops an hour before now (`settleMs`): rows land a few minutes after the call, and live events first.

## Snowflake Cortex

Tested against a Cortex-enabled account (Claude, OpenAI and Llama models; live and both backfills).

Point a client at Cortex with a programmatic access token. The wrapper recognises `*.snowflakecomputing.com` (pass
`gateway: "snowflake"` for another domain) and then:

- names each call's events after Snowflake's request id, `sf-<x-snowflake-request-id>-<token type>`: the
  `REQUEST_ID` that `CORTEX_REST_API_USAGE_HISTORY` keeps;
- finds the maker from the Cortex model name: `claude-haiku-4-5` is Anthropic, `openai-gpt-5-mini` is billed as
  openai/gpt-5-mini, `llama3.1-8b` as meta/llama-3.1-8b. For other models pass `model: "maker/model"`.

For Claude, use the `@anthropic-ai/sdk` client on Cortex's Messages API: it reports cache writes and reads apart.
Pass the token as `authToken` (Cortex refuses it as `apiKey`):

```ts
const claude = withSolvimon(new Anthropic({
  authToken: process.env.SNOWFLAKE_PAT, apiKey: null,
  baseURL: "https://<account>.snowflakecomputing.com/api/v2/cortex",
}), solvimon);
await claude.messages.create({ model: "claude-haiku-4-5", max_tokens: 1024, messages });
```

For the other models, use the `openai` client on Cortex's OpenAI-compatible endpoint:

```ts
const cortex = withSolvimon(new OpenAI({
  apiKey: process.env.SNOWFLAKE_PAT,
  baseURL: "https://<account>.snowflakecomputing.com/api/v2/cortex/v1",
}), solvimon);
await cortex.chat.completions.create({ model: "openai-gpt-5-mini", messages, user: "acme" });
```

Claude through the OpenAI-compatible endpoint is tracked too, with one gap: with prompt caching, Cortex reports a
cache write as `cached_tokens`, the same as a cache read, and a write costs about 12 times as much. The SDK bills
the call's input and output, leaves the cached tokens out and says so through `onError`. `backfillSnowflake` then
bills them with their real type, and nothing is billed twice.

**Backfill.** `backfillSnowflake` reads `SNOWFLAKE.ACCOUNT_USAGE` through the SQL API:

- `source: "rest"` (default): `CORTEX_REST_API_USAGE_HISTORY`, one row per REST call, named like the live path, so a
  call already tracked live is billed once.
- `source: "aisql"`: `CORTEX_AISQL_USAGE_HISTORY`, the usage of `AI_COMPLETE` and the other AI SQL functions, which
  never pass through the SDK. Rows are named `sfq-<query id>-<function>-<model>-<time>`.

```ts
const { cursor } = await backfillSnowflake({
  host: "https://<account>.snowflakecomputing.com",
  token: process.env.SNOWFLAKE_PAT, // a role that can read SNOWFLAKE.ACCOUNT_USAGE (SNOWFLAKE.USAGE_VIEWER)
  warehouse: "COMPUTE_WH",
  usage, source: "rest", since: lastCursor ?? "2026-12-01T00:00:00Z",
});
```

- Tokens come from `TOKENS_GRANULAR`, each key its own type: `input`, `output`, `cache_read_input` (Cached Input),
  `cache_write_input` (Cache Write). A row with only a total is reported as unmapped, not guessed.
- The views don't know your customers. The customer comes from the `customer` option (a string, or a function of the
  row, which has `user_id` and `query_tag`), else the row's `QUERY_TAG` (`{"solvimon_customer":"acme"}` or
  `solvimon_customer=acme`, set with `ALTER SESSION SET QUERY_TAG` for AI SQL), else `defaultCustomer`.
- The views give each row the hour it falls in, not the exact time, so backfilled events are timestamped at the start
  of that hour. Rows showed up within minutes in testing, but Snowflake allows hours, so the backfill stops 3 hours
  before now (`settleMs`).
- The views count reasoning as output. A call tracked live keeps its Reasoning split, because Solvimon keeps the
  first event with a reference.
- A programmatic access token needs a network policy on the user, or an authentication policy that allows PATs without one.

## Who gets billed

In order: the `customer` option (a string, or a function of the request params), the customer set with
`withCustomer(customer, fn)` for calls made inside `fn`, the request's own user field (see the table), then
`defaultCustomer`. A call with none of these is not sent; `onError` reports it.

## Serverless and shutdown

Events are sent in batches: after 50 events or 1 second, whichever comes first, in requests of at most 50 events
(Solvimon's limit). A serverless function
can be frozen before that happens, so await a flush before returning:

```ts
await client.solvimon.flush();
```

## What is sent

One event per token type on the `llm_token_usage` meter (or your own, see [Meters](#meters)): Input, Cached Input, Cache Write,
Cache Write 1h, Output and Reasoning. Totals from OpenRouter include their parts (prompt tokens include
cached reads and cache writes; completion tokens include reasoning), so the parts are subtracted and no
token is charged twice. Properties: provider, model (as named on the rate card), service tier, token type,
prompt size.

Each event's reference is the provider's id for the response plus the token type: `or-<OpenRouter generation id>-<token type>`,
`anthropic-msg_…-output`, `bedrock-<request id>-input` and so on. Solvimon ignores a reference it has already seen,
so retries are safe, and running this SDK next to the OpenRouter Broadcast relay does not double count (both
build the same references; verified on an invoice).

How providers count tokens differs, and the SDK evens it out: OpenAI-style totals include their cached and
reasoning parts, which are subtracted; Anthropic and Bedrock report input without cache reads and writes;
Gemini counts thoughts apart from output and bills tool results as input. Anthropic doesn't report thinking
tokens separately, so they arrive as Output.

## Cost

OpenRouter is the only provider that reports what a call cost, so `llm_cost` is only sent for OpenRouter
traffic. For direct provider calls your cost is the provider's list price, which is what the rate card is
built from.

Send cost to track your margin. What Solvimon bills your customer (the rate card price plus your markup) is your revenue; `llm_cost` is what OpenRouter actually charged you for the same request. With both on the same events you can compare revenue and cost per customer, model or invoice, and see your real margin, also when your OpenRouter price differs from the provider's list price or a customer brings their own key.

Events also carry `llm_cost` (USD amount) from `usage.cost`, spread over the token-type events; the parts add up to `usage.cost` exactly. It's left out when OpenRouter returns no cost.

With bring-your-own-key (`usage.is_byok: true`), `usage.cost` is only OpenRouter's fee and the provider bills the customer's key separately. The SDK then records the full cost: `usage.cost` + `cost_details.upstream_inference_cost`. Without BYOK the upstream figure is already inside `usage.cost` and isn't added. The upstream prompt/completion split is used as the ratio for dividing the cost over input-side and output-side events. The `llm_token_usage` meter needs an optional AMOUNT value `llm_cost`.

## Errors

Tracking never throws into your request. Network errors, 429 and 5xx are retried with backoff (5 times by
default, 0.5 to 8 seconds apart: about 15 seconds). Other 4xx responses are not retried: the events are dropped and
passed to `onError`. Error messages carry Solvimon's `X-Request-Id`; give it to Solvimon support when you report one.

Without a store, events Solvimon still can't take after the retries go to `onError` (`err.events`) and are not kept.
Use a store to keep them, see [Outages: the store](#outages-the-store).

Solvimon refuses a whole request when one event in it is bad, for example a customer it doesn't know, or a model that
is not in the meter's list. The error names that event, so the SDK drops it, together with the other events that would
fail the same way (all of that customer's, or all with that model), and sends the rest again. `onError` gets the dropped
events.

### Outages: the store

Solvimon's [ingestion guide](https://docs.solvimon.com/platform-guides/meter-and-event-design/usage-events/event-ingestion-api#best-practices)
advises storing events before sending them, so none are lost. Pass a `store` and the SDK does that:

```ts
import { SolvimonUsage, fileStore } from "@solvimon/llm-metering";

const usage = new SolvimonUsage({ apiKey, environment: "live", store: fileStore("/var/lib/myapp/solvimon") });
```

- Every batch (at most 50 events) is saved before it is sent, and removed once Solvimon took it or refused it for good
  (such as an unknown customer).
- When Solvimon stays unreachable after the retries, the batch stays in the store. The rest of that flush goes
  straight to the store instead of spending the retries again, and while something waits in the store, later flushes
  try once without retries. `onError` is told once per flush, with `err.stored: true` and `err.count`.
- Kept batches are sent again, oldest first: when the SDK starts (so a restart picks them up), every `retryStoredMs`
  (60 seconds by default; 0 turns it off) while something is kept, and after the next send that succeeds. Each try
  sends a kept batch once and stops at the first one Solvimon still can't take. `usage.resendStored()` does it now.
- A batch sent twice (say a crash right after Solvimon took it) is stored once: Solvimon marks the second copy
  `DUPLICATE`, because every event has a fixed reference.
- The only events not yet protected are those still queued in memory, at most 1 second's worth (`flushIntervalMs`).

`fileStore(dir)` writes one JSON file per batch, under a temporary name first and then renamed, so a crash never
leaves half a batch. Several processes can share the folder. Use a folder that survives a restart: on serverless
platforms with no lasting disk, write your own store on a database or a queue. Any object with these methods works,
each may return a Promise:

```ts
const store = {
  save: async (events) => id,        // keep one batch, return its id
  list: async () => [{ id, events }], // every kept batch, oldest first
  remove: async (id) => {},           // forget a batch
};
```

If saving fails the batch is still sent; `onError` says the store could not save it.

### Unknown customers

Set `createCustomer` (`create_customer` in Python) to create a customer Solvimon doesn't know, and then send its
usage:

```ts
const client = withSolvimon(openai, {
  apiKey: process.env.SOLVIMON_API_KEY,
  environment: "live",
  createCustomer: true, // a processing-only organization, named after its reference
});

// or decide per customer: return the customer to create, true if you created it yourself, or null to drop its usage
createCustomer: async (reference) => {
  const account = await db.accounts.find(reference);
  return account && { type: "ORGANIZATION", organization: { legal_name: account.name } };
},
```

- The customer is created as **processing-only** (role `PROCESSING_ONLY`): Solvimon records its usage, but it gets
  no invoices of its own. To bill it, give it a parent, or return your own `roles` from the function.
- It is created as **ACTIVE**: Solvimon refuses usage for a DRAFT customer. The API key needs permission to create
  and activate customers.
- Each reference is tried once per `SolvimonUsage`. If creating it fails, `onError` says why and that customer's
  usage is dropped until the process restarts.
- A new customer has no subscription or parent, so its usage shows in Unbilled usage until it has one. Then
  reprocess it.

## Meters

The SDK sends to one of two kinds of meter.

**The managed meter** (the default, `meter: "managed"`) is Solvimon's `llm_token_usage` meter. The managed LLM rate
cards are built on it, so its shape is fixed: properties `llm_provider`, `llm_model`, `llm_service_tier`,
`llm_token_type` and `llm_prompt_tokens`, values `llm_tokens` and `llm_cost`. The SDK never changes this meter or
its properties. A model or provider the meter doesn't list is refused, and those events are dropped and passed to
`onError`; Solvimon adds new models to the meter and its rate cards.

**A custom meter** is the platform's own. Name it, and say how the SDK's fields map onto it:

```ts
const client = withSolvimon(openai, {
  apiKey: process.env.SOLVIMON_API_KEY,
  environment: "live",
  meter: {
    reference: "ai_usage",
    // the platform's reference for each SDK field; false leaves it out
    properties: { model: "ai_model", serviceTier: false, promptTokens: false },
    values: { tokens: "ai_tokens", cost: false },
    // the platform's own properties: fixed, or a function of each response
    extraProperties: ({ customer, model }) => ({ app: "web", plan: plans.get(customer) }),
    setup: true,    // default: create the meter, and add properties and values it is missing
    autoEnum: true, // default: add a new value (a new model, say) to an ENUM property's list
  },
});

// per call
client.solvimon.track(response, { customer: "acme", properties: { feature: "chat" } });
```

The SDK fields are `provider`, `model`, `serviceTier`, `tokenType`, `promptTokens` (properties) and `tokens`, `cost`
(values). Unless you name others, a custom meter uses `provider`, `model`, `service_tier`, `token_type`,
`prompt_tokens`, `tokens` and `cost`; never the managed meter's `llm_*` ones, because properties and values are shared
by every meter on the platform.

The SDK keeps a custom meter in step with the events, only when Solvimon refuses them, so the normal path costs no
extra calls:

| Solvimon refuses the events because | `setup` / `autoEnum` on | off |
| --- | --- | --- |
| the meter doesn't exist | creates it, with a property or value for each field sent | all events dropped |
| a property or value doesn't exist, or isn't on the meter | creates it and adds it to the meter, optional | those events dropped |
| an ENUM property doesn't list a value | adds every new value in the batch to the list in one update | those events dropped |

Then it sends again. A change takes about a second to reach ingest, so the SDK waits 1 s, then 1, 2 and 4 s while
Solvimon still refuses, before it drops the events. Each change is reported to `onMeterChange` (default
`console.info`). Created properties: provider, model, service tier and token type are ENUM, seeded with the values
being sent (an ENUM can't be created empty); prompt tokens NUMBER; your own properties STRING. Values: tokens NUMBER,
cost AMOUNT.

- The SDK never removes anything, never makes a property required, and never changes a property's type. Solvimon
  allows adding to an ENUM list, not removing from it.
- It refuses to create or change anything the managed meter uses, also when a custom meter names one of its
  properties.
- The API key needs permission to create and change meters, meter properties and meter values. Without it, the
  change fails, `onError` says why, and those events are dropped.
- To keep a meter exactly as you defined it, set `setup: false` and `autoEnum: false`.

## Other usage: trackEvent

The same client sends usage for any other meter on your platform, such as API calls, storage, seats or minutes.
These events go through the same batches, retries, store and customer creation as LLM usage.

```ts
const usage = new SolvimonUsage({ apiKey: process.env.SOLVIMON_API_KEY, environment: "live" });
usage.trackEvent({
  meter: "api_calls",                       // the meter's reference
  customer: "acme-corp",                    // default: withCustomer's, then defaultCustomer
  properties: { endpoint: "/v1/search", region: "eu" },
  values: { calls: 1, fee: { amount: 0.25, currency: "EUR" } },  // numbers, or { amount, currency } for AMOUNT
  reference: requestId,                     // optional idempotency key: Solvimon drops a reference it has seen
  timestamp: new Date(),                    // optional: a Date, an ISO string or epoch seconds; default now
});
```

- `trackEvent` never throws. A bad event goes to `onError` and is not queued. That covers a missing meter,
  customer or value, a value that isn't a number, or the managed `llm_token_usage` meter, which only `track()`
  feeds.
- Property values are sent as strings. At least one value is required.
- Without `reference`, each call gets a new one. Retries of a batch are still safe, but calling `trackEvent` twice
  for the same thing sends it twice.
- By default the SDK changes nothing on these meters. If the platform doesn't have the meter, a property or a value,
  or an ENUM property doesn't list the value, Solvimon refuses those events. They go to `onError`, and the rest of
  the batch is still sent.
- To let the SDK set them up, pass `eventMeters`:

  ```ts
  new SolvimonUsage({ ..., eventMeters: { setup: true, autoEnum: true } });
  ```

  - `setup` creates a missing meter, property or value. Properties are created as STRING; values as NUMBER, or
    AMOUNT when you pass `{ amount, currency }`.
  - `autoEnum` adds new values to an existing ENUM property's list.
  - Both are off by default, so a typo in a meter reference doesn't become a new meter.
  - The rules from [Meters](#meters) still apply: the managed meter and its properties are never changed.

## Keep the key on the server

The Solvimon API key can write usage for any customer. Use it only in backend code, never in a browser or
mobile app.

## Without the wrapper

```ts
import { SolvimonUsage } from "@solvimon/llm-metering";
const usage = new SolvimonUsage({ apiKey: process.env.SOLVIMON_API_KEY, environment: "live" });
usage.track(openRouterResponse, { customer: "acme-corp" });
usage.track(anthropicMessage, { customer: "acme-corp", api: "anthropic" });
usage.track(converseOutput, { customer: "acme-corp", api: "bedrock", model: "anthropic.claude-sonnet-5-5-20261001-v1:0" });
```

`api` is one of `openrouter` (the default), `openai`, `openai-responses`, `anthropic`, `gemini`, `mistral`, `bedrock`.

## Development

```bash
npm test             # unit tests, including the provider SDKs with their HTTP mocked
npm run models       # refresh both model lists from the rate cards (reads ~/code/llm-prices)
npm run typecheck    # types against the real provider clients
OPENROUTER_API_KEY=... SOLVIMON_API_KEY=... npm run live   # real calls, Solvimon test
```

`src/providers.js` and `python/solvimon_llm_metering/providers.py` read the same responses the same way; both
run `test/fixtures/providers.json`. Change them together.

## Without code changes: the Broadcast relay

Customers who can't add the SDK can turn on OpenRouter Broadcast and point it at the relay in
[Solvimon/openrouter-broadcast-relay](https://github.com/Solvimon/openrouter-broadcast-relay), a Cloudflare
Worker. It produces the same events and references, so a generation sent both ways is counted once. Two
differences: Broadcast sends prompts and completions through the relay, and for bring-your-own-key traffic it
only knows OpenRouter's fee, not the provider's bill. `src/cost.js` and `src/models.json` are shared with the
relay: change them in both repos.

## License

MIT. See [LICENSE](LICENSE).
