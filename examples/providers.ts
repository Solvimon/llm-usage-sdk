// Type-check only: withSolvimon keeps each real client's own types.
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { Mistral } from "@mistralai/mistralai";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { withSolvimon, withCustomer } from "@solvimon/llm-metering";

const s = { apiKey: "y", environment: "test" as const };

export async function run(): Promise<void> {
  const openai = withSolvimon(new OpenAI({ apiKey: "x" }), s);
  const r: OpenAI.Responses.Response = await openai.responses.create({ model: "gpt-5.5", input: "hi", user: "acct-1" });
  const anthropic = withSolvimon(new Anthropic({ apiKey: "x" }), s);
  const m: Anthropic.Message = await anthropic.messages.create({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [], metadata: { user_id: "acct-1" } });
  const gemini = withSolvimon(new GoogleGenAI({ apiKey: "x" }), s);
  const g: string | undefined = await withCustomer("acct-1", async () => (await gemini.models.generateContent({ model: "gemini-3.5-flash", contents: "hi" })).text);
  const mistral = withSolvimon(new Mistral({ apiKey: "x" }), { ...s, defaultCustomer: "acct-1" });
  await mistral.chat.complete({ model: "mistral-large-2512", messages: [{ role: "user", content: "hi" }] });
  const bedrock = withSolvimon(new BedrockRuntimeClient({ region: "us-east-1" }), { ...s, customer: "acct-1" });
  await bedrock.send(new ConverseCommand({ modelId: "anthropic.claude-sonnet-5-5-20261001-v1:0", messages: [] }));
  await Promise.all([openai, anthropic, gemini, mistral, bedrock].map((c) => c.solvimon.flush()));
  void r; void m; void g;
}
