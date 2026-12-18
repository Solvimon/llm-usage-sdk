// Send a saved OpenRouter trace through the relay locally, against the real Solvimon API.
//   SOLVIMON_API_KEY=... node scripts/replay.mjs test/sample-genai.json [--customer ref] [--live]
import { readFileSync } from "node:fs";
import { handle } from "../src/worker.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
let body = readFileSync(file, "utf8");
const customer = opt("--customer");
if (customer) body = body.replaceAll('"acme-corp"', JSON.stringify(customer));
const env = { RELAY_TOKEN: "local",
  SOLVIMON_API_KEY: process.env.SOLVIMON_API_KEY,
  SOLVIMON_API: args.includes("--live") ? "https://api.solvimon.com/v1" : process.env.SOLVIMON_API,
  DEFAULT_CUSTOMER: customer,
};
const res = await handle(new Request("http://local/", { method: "POST", headers: { authorization: "Bearer local" }, body }), env);
console.log(res.status, JSON.stringify(await res.json(), null, 1));
