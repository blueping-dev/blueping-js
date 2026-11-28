// Run by test/runtimes.test.mjs with Deno: verifies a webhook and sends one email.
import { Blueping, verifyWebhook } from "../../dist/index.js";

const [baseUrl, rawBody, signature, secret] = Deno.args;
const event = await verifyWebhook({ rawBody, signature, secret });
const blueping = new Blueping({ apiKey: "bp_live_deno", baseUrl });
const sent = await blueping.inboxes.send("inb_1", { to: "ana@example.com", subject: "Hello", text: "Hello from Deno" });
console.log(JSON.stringify({ type: event.type, id: sent.id }));
