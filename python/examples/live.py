"""Live check: real calls through the SDK, usage sent to Solvimon test. Each provider runs only if its key is set.

    SOLVIMON_API_KEY=... OPENROUTER_API_KEY=... [OPENAI_API_KEY=... ANTHROPIC_API_KEY=... GEMINI_API_KEY=...] \
        python examples/live.py [customer]
"""
import os
import sys

from solvimon_llm_metering import SolvimonUsage, with_customer, with_solvimon

customer = sys.argv[1] if len(sys.argv) > 1 else "openrouter-relay-test"
sent = []
usage = SolvimonUsage(os.environ["SOLVIMON_API_KEY"], "test", on_error=lambda e: print("solvimon:", e))
_track = usage.track
usage.track = lambda res, **kw: (sent.append(kw.get("api")), _track(res, **kw))[1]
ask = [{"role": "user", "content": "Name three rivers."}]

if os.environ.get("OPENROUTER_API_KEY"):
    import openai
    c = with_solvimon(openai.OpenAI(base_url="https://openrouter.ai/api/v1", api_key=os.environ["OPENROUTER_API_KEY"]), usage=usage)
    r = c.chat.completions.create(model="z-ai/glm-5.3:free", messages=ask, user=customer, max_tokens=200)
    print("openrouter", r.id, r.usage)
    for _ in c.chat.completions.create(model="z-ai/glm-5.3:free", messages=ask, user=customer, max_tokens=200, stream=True):
        pass
    print("openrouter stream tracked:", sent.count("openrouter"))

if os.environ.get("OPENAI_API_KEY"):
    import openai
    c = with_solvimon(openai.OpenAI(), usage=usage)
    print("openai", c.chat.completions.create(model="gpt-5.4-nano", messages=ask, user=customer).usage)
    print("openai responses", c.responses.create(model="gpt-5.4-nano", input="Name three rivers.", user=customer).usage)

if os.environ.get("ANTHROPIC_API_KEY"):
    import anthropic
    c = with_solvimon(anthropic.Anthropic(), usage=usage)
    print("anthropic", c.messages.create(model="claude-haiku-5-5", max_tokens=200, messages=ask, metadata={"user_id": customer}).usage)

if os.environ.get("GEMINI_API_KEY"):
    from google import genai
    c = with_solvimon(genai.Client(), usage=usage)
    with with_customer(customer):
        print("gemini", c.models.generate_content(model="gemini-3.5-flash", contents="Name three rivers.").usage_metadata)

usage.flush()
print("tracked:", sent)
