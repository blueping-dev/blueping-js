// Webhooks from a terminal: list, add, remove and test. A webhook's signing secret is shown once, when it is made:
// at a terminal it prints there, and anywhere else it goes to a private file or stays hidden, never into a log.
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { WebhookEventType } from "../types.js";
import { UsageError, type Flags } from "./args.js";
import type { CliContext } from "./context.js";
import { clean, Printer } from "./output.js";
import { connect } from "./session.js";

export async function list(ctx: CliContext, out: Printer, flags: Flags): Promise<number> {
  const { client } = await connect(ctx);
  const hooks = await client.webhooks.list();
  if (flags.json) {
    out.json(hooks);
    return 0;
  }
  if (!hooks.data.length) {
    out.line("No webhook yet. Add one with: npx blueping webhooks add https://example.com/blueping");
    return 0;
  }
  for (const hook of hooks.data) {
    const events = hook.events.includes("*") ? "every event" : hook.events.join(", ");
    out.line(`${clean(hook.url)}  ${out.dim(clean(hook.id))}  ${out.dim(`${clean(events)}${hook.enabled === false ? ", off" : ""}`)}`);
  }
  return 0;
}

export async function add(ctx: CliContext, out: Printer, err: Printer, args: string[], flags: Flags): Promise<number> {
  const [url] = args;
  if (!url || args.length > 1 || !/^https:\/\//i.test(url)) throw new UsageError("Give the https:// address that receives the events.", ["Example: npx blueping webhooks add https://example.com/blueping --events email.received"]);
  const events = flags.events ? (flags.events.split(",").map((event) => event.trim()).filter(Boolean) as (WebhookEventType | "*")[]) : ["email.received"];
  const { client } = await connect(ctx);
  const hook = await client.webhooks.create({ url, events: events as WebhookEventType[] });
  const { secret, ...shown } = hook;
  let savedTo: string | null = null;
  if (flags.secretFile && secret) {
    const path = resolve(flags.secretFile);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${secret}\n`, { mode: 0o600 });
    await chmod(path, 0o600);
    savedTo = path;
  }
  // The secret goes to a person at a terminal, or to the file asked for; never to a pipe, where logs keep it.
  const atTerminal = Boolean(ctx.stdout.isTTY) && !flags.json;
  if (flags.json) {
    out.json({ ...shown, secret: savedTo ? `(saved to ${savedTo})` : "(hidden: pass --secret-file <path> to keep it)" });
    return 0;
  }
  out.line(`${out.green("✓")} ${clean(hook.url)} gets ${clean(events.join(", "))} ${out.dim(clean(hook.id))}`);
  if (savedTo) out.line(`Its signing secret is saved in ${savedTo}, readable only by you.`);
  else if (atTerminal) {
    out.line("Its signing secret, shown this once. Keep it as BLUEPING_WEBHOOK_SECRET:");
    out.line(`  ${clean(secret ?? "")}`);
  } else err.line("Its signing secret stays hidden outside a terminal. Remove this webhook and add it again with --secret-file <path> to keep the secret.");
  return 0;
}

export async function remove(ctx: CliContext, out: Printer, args: string[], flags: Flags): Promise<number> {
  const [id] = args;
  if (!id || args.length > 1) throw new UsageError("Give the webhook's id, we_...", ["See them with: npx blueping webhooks"]);
  const { client } = await connect(ctx);
  await client.webhooks.delete(id);
  if (flags.json) out.json({ id, deleted: true });
  else out.line(`${out.green("✓")} Removed ${clean(id)}.`);
  return 0;
}

export async function test(ctx: CliContext, out: Printer, args: string[], flags: Flags): Promise<number> {
  const [id] = args;
  if (!id || args.length > 1) throw new UsageError("Give the webhook's id, we_...", ["See them with: npx blueping webhooks"]);
  const { client } = await connect(ctx);
  const sent = await client.webhooks.test(id);
  if (flags.json) out.json(sent);
  else out.line(`${out.green("✓")} A signed test.ping is on its way to ${clean(id)}.`);
  return 0;
}
