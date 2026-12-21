"""Send LLM token usage to Solvimon's managed LLM rate cards, from inside your app.

Works with OpenRouter, OpenAI (and OpenAI-compatible endpoints), Anthropic, Gemini, Mistral and Bedrock.
Only token counts leave the process; prompts and completions never do.
"""
from .cloudflare import CUSTOMER_KEY, backfill_cloudflare, customer_of_log, gateway_response, log_to_generation
from .databricks import DATABRICKS_ENDPOINT_KEY, backfill_databricks, customer_of_row, row_to_generation
from .mapping import generation_to_events, response_to_events
from .snowflake import backfill_snowflake, snowflake_row_to_generation, split_granular
from .meter import MANAGED, resolve_meter, to_meter
from .providers import (APIS, bedrock_model, cloudflare_gateway, cloudflare_slug, databricks_slug, databricks_workspace,
                        snowflake_account, snowflake_slug,
                        learn_models, provider_of_base_url, resolve_model,
                        split_usage, to_generation)
from .store import FileStore, MemoryStore
from .usage import SolvimonError, SolvimonUsage, to_event, with_customer
from .wrap import detect_api, with_solvimon

__version__ = "0.13.0"

__all__ = [
    "APIS", "CUSTOMER_KEY", "DATABRICKS_ENDPOINT_KEY", "FileStore", "MANAGED", "MemoryStore", "learn_models", "SolvimonError", "SolvimonUsage", "backfill_cloudflare", "backfill_databricks", "backfill_snowflake", "bedrock_model",
    "cloudflare_gateway", "cloudflare_slug", "customer_of_log", "customer_of_row", "databricks_slug", "databricks_workspace", "detect_api", "gateway_response", "generation_to_events",
    "log_to_generation",
    "provider_of_base_url", "resolve_meter", "resolve_model", "response_to_events", "row_to_generation", "snowflake_account", "snowflake_row_to_generation", "snowflake_slug", "split_granular", "split_usage", "to_event", "to_generation", "to_meter",
    "with_customer", "with_solvimon",
]
