// Type-check only: the SDK's types against the real openai client.
import OpenAI from "openai";
import { withSolvimon } from "@solvimon/openrouter";

const client = withSolvimon(new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey: "x" }), {
  apiKey: "y",
  environment: "test",
});

export async function run(): Promise<string | null> {
  const res = await client.chat.completions.create({ model: "anthropic/claude-sonnet-5.5", messages: [{ role: "user", content: "hi" }], user: "acct-1" });
  await client.solvimon.flush();
  return res.choices[0].message.content;
}
