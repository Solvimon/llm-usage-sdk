# solvimon-llm-metering (Python)

Bill your customers for the LLM tokens they use, priced by Solvimon's managed LLM rate cards. Wrap your
LLM client once; after each call the SDK reads the usage the provider returns and sends token counts to
Solvimon from a background thread. Prompts and completions never leave your app.

Works with `openai` (OpenRouter, OpenAI, Azure and OpenAI-compatible endpoints), `anthropic`,
`google-genai`, `mistralai` and boto3 `bedrock-runtime`, sync and async. It is the Python twin of the
[TypeScript SDK](../README.md): same events, same references, same rules. Python 3.9+, no dependencies.

```bash
pip install "solvimon-llm-metering @ git+https://github.com/Solvimon/solvimon-llm-metering-sdk@v0.13.0#subdirectory=python"
```

It isn't on PyPI. Before 0.9.0 it was called `solvimon-llm-usage` (`import solvimon_llm_usage`), and before 0.3.0 `solvimon-openrouter`. Always install a version tag, as above: without one you get whatever is on `main`. Every version has a tag `vX.Y.Z`, see [Releases](https://github.com/Solvimon/solvimon-llm-metering-sdk/releases).

```python
import os
import openai
from solvimon_llm_metering import with_solvimon

client = with_solvimon(
    openai.OpenAI(base_url="https://openrouter.ai/api/v1", api_key=os.environ["OPENROUTER_API_KEY"]),
    os.environ["SOLVIMON_API_KEY"], "live",  # or "test"
)

res = client.chat.completions.create(
    model="anthropic/claude-sonnet-5.5",
    messages=messages,
    user=account.id,  # the customer's reference in Solvimon
)
```

`with_solvimon` patches the client in place and returns it, with `client.solvimon` set.

## Providers

| Client | Calls tracked | Customer from the request |
|---|---|---|
| `openai.OpenAI` / `AsyncOpenAI` | `chat.completions.create`, `responses.create` (also `stream=True`) | `user` / `safety_identifier` |
| `anthropic.Anthropic` / `AsyncAnthropic` | `messages.create`, `messages.stream` | `metadata["user_id"]` |
| `google.genai.Client` | `models` and `aio.models`: `generate_content`, `generate_content_stream`; chats too | none: use `with_customer` |
| `mistralai` `Mistral` | `chat.complete`, `chat.stream`, `complete_async`, `stream_async` | none: use `with_customer` |
| `boto3.client("bedrock-runtime")` | `converse`, `converse_stream` | none: use `with_customer` |

```python
import anthropic, boto3
from google import genai
from solvimon_llm_metering import SolvimonUsage, with_customer, with_solvimon

usage = SolvimonUsage(os.environ["SOLVIMON_API_KEY"], "live")  # one queue for all clients
claude = with_solvimon(anthropic.Anthropic(), usage=usage)
gemini = with_solvimon(genai.Client(), usage=usage)
bedrock = with_solvimon(boto3.client("bedrock-runtime"), usage=usage)

claude.messages.create(model="claude-sonnet-5-5", max_tokens=1024, messages=messages, metadata={"user_id": account.id})
with with_customer(account.id):  # also carries into asyncio tasks started inside
    gemini.models.generate_content(model="gemini-3.5-flash", contents=contents)
    bedrock.converse(modelId="eu.anthropic.claude-sonnet-5-5-20261001-v1:0", messages=messages)
```

Mistral's OpenAI-compatible endpoint refuses `user`, so with `openai` pointed at `api.mistral.ai` set the
customer with `with_customer`. Mistral's `-latest` names (`ministral-3b-latest`) are billed as the dated model
they point to (`ministral-3b-2512`).

For an OpenAI-compatible host the SDK doesn't recognise, pass `provider="deepseek"` (the rate card's
provider). For a Bedrock application inference profile, pass `model="anthropic/claude-sonnet-5-5"`.

## Cloudflare AI Gateway

Point the client at the gateway as usual (`https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/{provider}`,
`/compat`, or the REST API on `api.cloudflare.com/client/v4/accounts/{account}/ai/v1`). `with_solvimon`
recognises these base URLs (pass `gateway="cloudflare"` for a custom domain) and then names each call's events
after the gateway's log id (`cf-<log id>-<token type>`), skips cache hits, and adds the customer to the request's
`cf-aig-metadata` as `solvimon_customer` (`gateway_metadata=False` to leave it alone).

`backfill_cloudflare` reads the gateway's logs and queues every successful, uncached call under the same
references, so a call already tracked live is billed once:

```python
from solvimon_llm_metering import SolvimonUsage, backfill_cloudflare

usage = SolvimonUsage(os.environ["SOLVIMON_API_KEY"], "live")
out = backfill_cloudflare(account_id=ACCOUNT_ID, gateway_id=GATEWAY_ID,
                          api_token=os.environ["CLOUDFLARE_API_TOKEN"],  # AI Gateway Read
                          usage=usage, since=last_cursor or "2026-12-01T00:00:00Z")
last_cursor = out["cursor"]  # the next run's since
```

The customer comes from the log's `solvimon_customer` metadata, else `customer=` (a string or a function of the
log entry), else `default_customer`. With `bodies=True` (default) each stored response is read so tokens split as
they do live; without one the log's own counts are used. It stops 5 minutes before now (`settle=300`), since logs
land after the call ends.

## Databricks Model Serving

Point `openai.OpenAI` (or `AsyncOpenAI`) at `https://<workspace>/serving-endpoints` and use the endpoint name as
the model. `with_solvimon` recognises Databricks hosts (`gateway="databricks"` for another domain), names each
call's events after Databricks' request id (`dbx-<x-request-id>-<token type>`), finds the model from the endpoint
name (`databricks-gpt-5-4-nano` is openai/gpt-5.4-nano; pass `model="maker/model"` for your own endpoints), and adds
`solvimon_customer` and `solvimon_endpoint` to the request's `usage_context` (`gateway_metadata=False` to leave it
alone; your own `extra_body={"usage_context": ...}` is kept).

`backfill_databricks` reads `system.serving.endpoint_usage` through a SQL warehouse and queues every successful
call under the same references, so a call already tracked live is billed once:

```python
from solvimon_llm_metering import SolvimonUsage, backfill_databricks

out = backfill_databricks(host="https://dbc-1234.cloud.databricks.com",
                          token=os.environ["DATABRICKS_TOKEN"],  # sql scope, SELECT on system.serving
                          warehouse_id=WAREHOUSE_ID, usage=usage, since=last_cursor or "2026-12-01T00:00:00Z")
last_cursor = out["cursor"]
```

Usage tracking must be on for the endpoint (it is by default for pay-per-token foundation models). The endpoint
comes from `system.serving.served_entities`, else the wrapper's `solvimon_endpoint`, else `endpoints=` (served
entity id -> endpoint or "maker/model"); rows with none count as `skipped["unmapped"]`. The table only has input
and output counts, so cached input is billed as Input and reasoning as Output; live events keep their exact split
because Solvimon keeps the first event with a reference, and the backfill stops an hour before now (`settle=3600`).

## Snowflake Cortex

Tested against a Cortex-enabled account (Claude, OpenAI and Llama models; live and both backfills).

`with_solvimon` recognises `*.snowflakecomputing.com` (`gateway="snowflake"` otherwise), names each call's events
after `x-snowflake-request-id` (`sf-<request id>-<token type>`) and finds the maker from the Cortex model name
(`openai-gpt-5-mini` is openai/gpt-5-mini; pass `model="maker/model"` for others).

For Claude, use `anthropic.Anthropic` on Cortex's Messages API, which reports cache writes and reads apart. Pass the
programmatic access token as `auth_token` (Cortex refuses it as `api_key`):

```python
claude = with_solvimon(anthropic.Anthropic(auth_token=os.environ["SNOWFLAKE_PAT"],
                                           base_url="https://<account>.snowflakecomputing.com/api/v2/cortex"), usage=usage)
```

For the other models, point `openai.OpenAI` at `https://<account>.snowflakecomputing.com/api/v2/cortex/v1`. Claude
through that endpoint is tracked too, but with prompt caching Cortex reports a cache write as `cached_tokens`, like a
read: the SDK bills input and output, leaves the cached tokens out and says so through `on_error`, and
`backfill_snowflake` bills them with their real type.

`backfill_snowflake` reads `CORTEX_REST_API_USAGE_HISTORY` (`source="rest"`, default: named like the live path, so
billed once) or `CORTEX_AISQL_USAGE_HISTORY` (`source="aisql"`: `AI_COMPLETE` and other AI SQL functions):

```python
from solvimon_llm_metering import backfill_snowflake

out = backfill_snowflake(host="https://<account>.snowflakecomputing.com", token=os.environ["SNOWFLAKE_PAT"],
                         warehouse="COMPUTE_WH", usage=usage, source="rest",
                         since=last_cursor or "2026-12-01T00:00:00Z")
```

Tokens come from `TOKENS_GRANULAR` (`input`, `output`, `cache_read_input`, `cache_write_input`); rows with only a
total are reported, not guessed. The customer comes from `customer=` (a string or a function of the row, which has
`user_id` and `query_tag`), else the row's `QUERY_TAG` (`{"solvimon_customer": "acme"}` or `solvimon_customer=acme`),
else `default_customer`. Rows carry the hour they fall in, so backfilled events are timestamped at the start of that
hour; reasoning is counted as output. Rows showed up within minutes in testing, but Snowflake allows hours, so it
stops 3 hours before now (`settle`).

## Who gets billed

In order: `customer=` (a string, or a function of the request's keyword arguments), `with_customer(...)`,
the request's own user field, then `default_customer`. A call with none of these is not sent; `on_error`
reports it.

## Flushing

Events are sent after 50 events or 1 second, whichever comes first, and at normal interpreter exit. In a
serverless function, flush before returning: `client.solvimon.flush()`, or `await client.solvimon.aflush()`
in async code.

## Refused events, new models and streams

- **Refused events are kept.** An event Solvimon refuses (a customer it doesn't know, a model not on the meter yet,
  a missing meter) waits in a rejected store and is sent again every 10 minutes (`retry_rejected_interval`), so it is
  billed once the cause is fixed. `on_error` is told once (`e.rejected` is True). `usage.resend_rejected()` sends them
  now, `usage.rejected()` lists them, `usage.clear_rejected()` forgets them. The store is in memory (at most 10,000
  events); pass your own as `rejected_store` (`save`, `list`, `remove`) to keep them across a restart.
  `rejected_store=False` drops them, as before 0.13.0.
- **New models.** When Solvimon refuses a model, the SDK reads the managed meter's model list (at most once a minute)
  and renames a dated name to the one the meter lists, such as `claude-opus-6-20270101` to `claude-opus-6`.
- **Streams.** `stream_options.include_usage` is added only for endpoints known to take it (OpenAI, Azure OpenAI,
  OpenRouter, Databricks, Snowflake, Cloudflare to OpenAI or OpenRouter). Set `stream_usage=True` for another endpoint
  that supports it. A stream that ends without usage goes to `on_error`.

## Without the wrapper

```python
usage = SolvimonUsage(os.environ["SOLVIMON_API_KEY"], "live")
usage.track(response, customer="acme-corp", api="anthropic")  # SDK object or dict
```

`api` is one of `openrouter` (the default), `openai`, `openai-responses`, `anthropic`, `gemini`, `mistral`,
`bedrock`.

## macOS: certificate errors

The SDK sends with Python's standard library. A Python from python.org on macOS has no CA certificates until you
run its `Install Certificates.command`. Until then every send fails with `CERTIFICATE_VERIFY_FAILED`, and `on_error`
reports the events as dropped. Run that command, or set `SSL_CERT_FILE=/etc/ssl/cert.pem`.

## Unknown customers

Set `create_customer=True` to create a customer Solvimon doesn't know (an ACTIVE, processing-only organization named
after its reference: it gets no invoices of its own), and then send its usage. Or pass a function of the reference that returns the customer to create, `True`
if it created the customer itself, or `None` to leave that customer's usage refused (it waits in the rejected store):

```python
def create_customer(reference):
    account = db.accounts.get(reference)
    return account and {"type": "ORGANIZATION", "organization": {"legal_name": account.name}}

client = with_solvimon(openai.OpenAI(), os.environ["SOLVIMON_API_KEY"], "live", create_customer=create_customer)
```

## Meters

By default the SDK sends to Solvimon's managed `llm_token_usage` meter, which the managed LLM rate cards are built on.
The SDK never changes it. To send to a meter of the platform's own, pass `meter`:

```python
client = with_solvimon(openai.OpenAI(), os.environ["SOLVIMON_API_KEY"], "live", meter={
    "reference": "ai_usage",
    "properties": {"model": "ai_model", "service_tier": False, "prompt_tokens": False},  # False leaves a field out
    "values": {"tokens": "ai_tokens", "cost": False},
    "extra_properties": lambda info: {"app": "web", "plan": plans.get(info["customer"])},  # or a dict
    "setup": True,      # default: create the meter, and add properties and values it is missing
    "auto_enum": True,  # default: add a new value (a new model, say) to an ENUM property's list
})

client.solvimon.track(response, customer="acme", properties={"feature": "chat"})
```

Fields: `provider`, `model`, `service_tier`, `token_type`, `prompt_tokens` (properties) and `tokens`, `cost`
(values). `on_meter_change` gets a line for each change the SDK makes. How it works: see
[Meters](../README.md#meters).

## Other usage: track_event

The same client sends usage for any other meter on your platform, such as API calls, storage, seats or minutes.
These events go through the same batches, retries and customer creation as LLM usage.

```python
usage = SolvimonUsage(os.environ["SOLVIMON_API_KEY"], "live")
usage.track_event(
    "api_calls",                              # the meter's reference
    customer="acme-corp",                     # default: with_customer's, then default_customer
    properties={"endpoint": "/v1/search", "region": "eu"},
    values={"calls": 1, "fee": {"amount": 0.25, "currency": "EUR"}},  # numbers, or amount + currency for AMOUNT
    reference=request_id,                     # optional idempotency key
    timestamp=datetime.now(timezone.utc),     # optional: a datetime, an ISO string or epoch seconds
)
```

`track_event` never raises: a bad event goes to `on_error`.

By default the SDK doesn't create or change these meters. If Solvimon refuses an event for a missing meter, property,
value or ENUM value, that event goes to `on_error` and the rest of the batch is still sent. To let the SDK set them
up, pass `event_meters={"setup": True, "auto_enum": True}`. See
[Other usage](../README.md#other-usage-trackevent) for the details.

What is sent, how cost works (OpenRouter only), errors and retries: see the [main README](../README.md).

## Development

```bash
cd python
python -m venv .venv && .venv/bin/pip install -e ".[test]"
.venv/bin/pytest                      # shared fixtures + the provider SDKs with their HTTP mocked
SOLVIMON_API_KEY=... OPENROUTER_API_KEY=... .venv/bin/python examples/live.py   # real calls, Solvimon test
```
