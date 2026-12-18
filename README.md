# @solvimon/openrouter

Bill your customers for the LLM tokens they use through OpenRouter, priced by Solvimon's managed LLM
rate cards. Wrap your OpenRouter client once; after each call the SDK reads the `usage` block OpenRouter
returns and sends token counts to Solvimon in the background. Prompts and completions never leave your app.

```bash
npm install github:Solvimon/openrouter-sdk openai
```

The package installs from this repository (it isn't on npm). Import it as `@solvimon/openrouter`. To pin a version, add a commit or tag: `github:Solvimon/openrouter-sdk#<commit>`.

```ts
import OpenAI from "openai";
import { withSolvimon } from "@solvimon/openrouter";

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

Streaming works the same way: the SDK asks OpenRouter for usage in the last chunk and sends it when
the stream ends.

## Who gets billed

In order: the `customer` option (a string, or a function of the request params), the request's `user`,
then `defaultCustomer`. A call with none of these is not sent; `onError` reports it.

## Serverless and shutdown

Events are sent in batches: after 100 events or 1 second, whichever comes first. A serverless function
can be frozen before that happens, so await a flush before returning:

```ts
await client.solvimon.flush();
```

## What is sent

One event per token type on the `llm_token_usage` meter: Input, Cached Input, Cache Write,
Cache Write 1h, Output and Reasoning. Totals from OpenRouter include their parts (prompt tokens include
cached reads and cache writes; completion tokens include reasoning), so the parts are subtracted and no
token is charged twice. Properties: provider, model (as named on the rate card), service tier, token type,
prompt size.

Each event's reference is `or-<OpenRouter generation id>-<token type>`. Solvimon ignores a reference it has
already seen, so retries are safe, and running this SDK next to the OpenRouter Broadcast relay does not
double count (both build the same references; verified on an invoice).

## Cost

Send cost to track your margin. What Solvimon bills your customer (the rate card price plus your markup) is your revenue; `llm_cost` is what OpenRouter actually charged you for the same request. With both on the same events you can compare revenue and cost per customer, model or invoice, and see your real margin, also when your OpenRouter price differs from the provider's list price or a customer brings their own key.

Events also carry `llm_cost` (USD amount) from `usage.cost`, spread over the token-type events; the parts add up to `usage.cost` exactly. It's left out when OpenRouter returns no cost.

With bring-your-own-key (`usage.is_byok: true`), `usage.cost` is only OpenRouter's fee and the provider bills the customer's key separately. The SDK then records the full cost: `usage.cost` + `cost_details.upstream_inference_cost`. Without BYOK the upstream figure is already inside `usage.cost` and isn't added. The upstream prompt/completion split is used as the ratio for dividing the cost over input-side and output-side events. The `llm_token_usage` meter needs an optional AMOUNT value `llm_cost`.

## Errors

Tracking never throws into your request. Network errors, 429 and 5xx are retried with backoff (5 times by
default); other 4xx responses are dropped and passed to `onError` with the events attached.

## Keep the key on the server

The Solvimon API key can write usage for any customer. Use it only in backend code, never in a browser or
mobile app.

## Without the wrapper

```ts
import { SolvimonUsage } from "@solvimon/openrouter";
const usage = new SolvimonUsage({ apiKey: process.env.SOLVIMON_API_KEY, environment: "live" });
usage.track(openRouterResponse, { customer: "acme-corp" });
```

## Development

```bash
npm test             # unit tests
npm run models       # refresh src/models.json from the rate cards (reads ~/code/llm-prices)
npm run typecheck    # types against the real openai client
OPENROUTER_API_KEY=... SOLVIMON_API_KEY=... npm run live   # real calls, Solvimon test
```

## Without code changes: the Broadcast relay

Customers who can't add the SDK can turn on OpenRouter Broadcast and point it at the relay in
[Solvimon/openrouter-broadcast-relay](https://github.com/Solvimon/openrouter-broadcast-relay), a Cloudflare
Worker. It produces the same events and references, so a generation sent both ways is counted once. Two
differences: Broadcast sends prompts and completions through the relay, and for bring-your-own-key traffic it
only knows OpenRouter's fee, not the provider's bill. `src/cost.js` and `src/models.json` are shared with the
relay: change them in both repos.

## License

MIT. See [LICENSE](LICENSE).
