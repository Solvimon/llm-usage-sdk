# OpenRouter → Solvimon relay

A Cloudflare Worker that receives [OpenRouter Broadcast](https://openrouter.ai/docs/guides/features/broadcast/webhook)
webhooks and ingests the token usage of every request into Solvimon, on the `llm_token_usage` meter of the
[managed LLM rate cards](https://docs.solvimon.com/platform-guides/products-and-pricing/rate-cards/managed-llm-rate-cards).
The customer's app does not change: OpenRouter sends a trace after each request, the relay turns it into events.

```
app → OpenRouter → Broadcast (Webhook) → relay → POST /v1/events/ingest-list
```

No dependencies. Node 20+ for the tests, `npx wrangler` to deploy.

## What it sends

One event per request and token type, for the root generation span of each trace (provider-attempt spans are
ignored):

| Event field | From the trace |
|---|---|
| `customer_reference` | the request's `user` field (`user.id`), else the API key label mapped in `CUSTOMERS`, else `DEFAULT_CUSTOMER` |
| `llm_provider`, `llm_model` | the model slug, `anthropic/claude-opus-5.5` → `anthropic`, `claude-opus-5-5`, matched against the model names on the cards (`src/models.json`) |
| `llm_service_tier` | billed service tier: `default` → `Standard`, `flex` → `Flex`, `priority` → `Priority` |
| `llm_token_type` + `llm_tokens` | `Input`, `Cached Input`, `Cache Write`, `Cache Write 1h`, `Output`, `Reasoning` |
| `llm_prompt_tokens` | input + cached + cache-write tokens |
| `reference` | `or-<traceId>-<spanId>-<token type>` |
| `timestamp` | end of the span |

OpenRouter's totals include their breakdowns (prompt tokens include cached tokens, completion tokens include
reasoning tokens: confirmed on a real response), so the relay subtracts them and no token is billed twice.
Cost-allocation counts are used when the trace has them.

Skipped, with a log line: traces with no customer, and models whose author is not one of the 20 providers on the
cards (for example `nvidia/...`). A model of a known provider that is not on its card yet is sent anyway, with a
warning.

## Deploy

Live (test API): `https://openrouter-solvimon-relay.solvimon-relay.workers.dev`. The relay refuses every
webhook call with 503 until `RELAY_TOKEN` is set, and with 401 when the bearer token doesn't match.
The current token is in the macOS Keychain as `openrouter-relay-token`.

```bash
npx wrangler login
npx wrangler secret put SOLVIMON_API_KEY     # key with METER_DATA.INGEST
npx wrangler secret put RELAY_TOKEN          # any long random string
npx wrangler deploy
```

Set `SOLVIMON_API` in `wrangler.toml` to `https://api.solvimon.com/v1` for a live platform. Optional vars:
`CUSTOMERS` (JSON, API key label → customer reference), `DEFAULT_CUSTOMER`, `DEBUG = "1"`.

Each event's `reference` is unique per trace, span and token type and stays the same if OpenRouter delivers a
trace again. Solvimon is idempotent on `reference`, so a redelivery is not billed twice.

## Connect OpenRouter

In OpenRouter, **Settings → Observability → Add destination → Webhook**:

- **URL**: the worker URL
- **Headers**: `{"Authorization": "Bearer <RELAY_TOKEN>"}`
- **Privacy mode**: on (prompts and completions are not needed)
- Turn on the **Cost** and **Identity** fields; **Cost allocation** (beta) gives the most precise token split
- **Test connection**: the relay answers OpenRouter's empty test payload with 200

Then tell each customer's requests apart: send `"user": "<customer reference>"` in the request body, or give each
customer their own OpenRouter API key and map its label in `CUSTOMERS`.

## First run: check the field names

OpenRouter's docs show two naming schemes for token counts (`gen_ai.usage.prompt_tokens` in the webhook example,
`gen_ai.usage.input_tokens.*` on the OTel page) and do not list every span attribute. The relay reads both, but
confirm with a real trace: deploy with `DEBUG = "1"`, make one request, and compare the payload in
`npx wrangler tail` with `FIELDS` in `src/map.js`. Save it in `test/` as a new sample.

## Develop

```bash
npm test                                   # unit tests, no network
python3 scripts/gen_models.py              # refresh src/models.json from ~/code/llm-prices after the cards change
SOLVIMON_API_KEY=... node scripts/replay.mjs test/sample-genai.json --customer openrouter-relay-test
```

`replay.mjs` sends a saved trace through the relay to the Solvimon test API (`--live` for the live API).
The test platform of the LLM rate cards has a customer `openrouter-relay-test` for this.

## Cost

Each event also carries `llm_cost`: an AMOUNT meter value in USD, taken from what OpenRouter reports for the generation (`gen_ai.usage.total_cost` / `input_cost` / `output_cost` in Broadcast, `usage.cost` in the SDK). OpenRouter reports cost per generation, not per token type. So prompt cost is spread over the input-side events and completion cost over Output and Reasoning, in proportion to tokens. Without a prompt/completion split, the total is spread over all events. The parts always add up to the reported cost exactly, so totals per customer, model or invoice are exact; the amount on a single token type is an estimate. When OpenRouter sends no cost, the value is left out. Free models report 0.

Bring-your-own-key: Broadcast marks these generations (`is_byok`) but sends only OpenRouter's own charge, not what the provider billed the customer's key. So for BYOK traffic the relay's `llm_cost` is OpenRouter's fee only. The SDK reads the upstream bill from the API response and records the full cost (fee + `upstream_inference_cost`).

In Solvimon (test platform): meter value `llm_cost` (optional on meter `llm_token_usage`) and usage metric `llm_cost_sum`, attached to the "LLM tokens" revenue item as a reporting metric. It is reported, not billed.
