# Changelog

Versions follow [semver](https://semver.org). Before 1.0.0, a minor version (0.x) may change the API.
Each version has a git tag `vX.Y.Z`; install a tag, not `main`.

## 0.13.0 (2026-12-21)
- Refused events are kept: an event Solvimon refuses waits in a rejected store and is sent again every 10 minutes. Once the cause is fixed (customer created, model added, meter set up), it is billed after all. In memory by default (at most 10,000 events), or your own `rejectedStore`. New: `resendRejected`, `rejected`, `clearRejected`, `rejectedStore`, `retryRejectedMs` (Python: `resend_rejected`, `rejected`, `clear_rejected`, `rejected_store`, `retry_rejected_interval`). `rejectedStore: false` drops them as before.
- New models: when Solvimon refuses a model, the SDK reads the managed meter's model list and renames a dated name to the one it lists, then sends again. `learnModels` / `learn_models` adds names by hand.
- `stream_options.include_usage` is only added for endpoints known to take it (OpenAI, Azure OpenAI, OpenRouter, Databricks, Snowflake, Cloudflare to OpenAI or OpenRouter). `streamUsage` / `stream_usage` overrides this. A stream that ends without usage goes to `onError`.

## 0.12.0 (2026-12-21)
- `trackEvent` / `track_event`: send usage for any meter on the platform, not only LLM tokens. They go through the same batches, retries and customer creation.
- `eventMeters` / `event_meters` (`setup`, `autoEnum`, both off by default) lets the SDK create or extend those meters.
- A refused meter only drops the events for that meter.

## 0.11.0 (2026-12-20)
- Optional `store` (`fileStore` / `FileStore`) keeps batches until Solvimon has taken them.
- Error messages include Solvimon's `X-Request-Id`.

## 0.10.0 (2026-12-19)
- Snowflake Cortex tested on a real account.
- Ingest batches of at most 50 events.

## 0.9.0 (2026-12-19)
- Packages renamed: `@solvimon/llm-metering` and `solvimon-llm-metering` (`import solvimon_llm_metering`).

## 0.8.0 (2026-12-19)
- Snowflake Cortex: live tracking, and backfill from `ACCOUNT_USAGE`.

## 0.7.0 (2026-12-19)
- Databricks Model Serving: live tracking, and backfill from `system.serving.endpoint_usage`.

## 0.6.1 (2026-12-19)
- Mistral's `-latest` aliases are billed as the dated model they point to.

## 0.6.0 (2026-12-19)
- Cloudflare AI Gateway: live tracking and backfill.

## 0.5.0 (2026-12-19)
- Choose between the managed `llm_token_usage` meter and your own meter (`setup`, `autoEnum`).

## 0.4.1 (2026-12-19)
- Every event with a refused value is dropped at once.
- Long error bodies are read in full.

## 0.4.0 (2026-12-19)
- Only the refused events are dropped.
- Unknown customers can be created as processing-only customers (`createCustomer`).

## 0.3.0 (2026-12-19)
- Packages renamed: `@solvimon/llm-usage` and `solvimon-llm-usage`.

## 0.2.0 (2026-12-18)
- Providers: OpenAI, Anthropic, Gemini, Mistral and Bedrock.
- Python SDK.

## 0.1.0 (2026-12-18)
- First version: OpenRouter usage to Solvimon, with the generation cost as `llm_cost`.
