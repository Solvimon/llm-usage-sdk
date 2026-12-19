// Live check: one normal and one streamed OpenRouter call through the SDK, usage sent to Solvimon test.
//   OPENROUTER_API_KEY=... SOLVIMON_API_KEY=... node examples/live.mjs [model] [customer]
import OpenAI from "openai";
import { withSolvimon } from "@solvimon/llm-metering";

const [model = "z-ai/glm-5.3:free", customer = "openrouter-relay-test"] = process.argv.slice(2);
const sent = [];
const client = withSolvimon(new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey: process.env.OPENROUTER_API_KEY }), {
  apiKey: process.env.SOLVIMON_API_KEY,
  environment: "test",
  onError: (e) => console.error("solvimon:", e.message),
});
const track = client.solvimon.track.bind(client.solvimon);
client.solvimon.track = (res, o) => { sent.push({ id: res.id, usage: res.usage }); return track(res, o); };

const res = await client.chat.completions.create({
  model, user: customer, max_tokens: 200, messages: [{ role: "user", content: "Name three rivers." }],
});
console.log("normal  ", res.id, res.usage);

const stream = await client.chat.completions.create({
  model, user: customer, max_tokens: 200, stream: true, messages: [{ role: "user", content: "Name three mountains." }],
});
let text = "";
for await (const chunk of stream) text += chunk.choices?.[0]?.delta?.content ?? "";
console.log("streamed", sent.at(-1)?.id, sent.at(-1)?.usage, `(${text.length} chars of content)`);

await client.solvimon.flush();
console.log(JSON.stringify({ ids: sent.map((s) => s.id) }));
