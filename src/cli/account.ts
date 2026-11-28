// The agent itself: signing up with no key, the owner's claim, its limits, the payment page for its owner, which key
// this terminal uses, and saving or forgetting that key. No command here ever prints a key.
import { Blueping, DEFAULT_BASE_URL } from "../client.js";
import { BluepingError } from "../errors.js";
import type { MailLimits, MailPeriod, MailPlanName } from "../types.js";
import { CliError, UsageError, type Flags } from "./args.js";
import { configPath, displayPath, envBaseUrl, removeConfig, resolveCredentials, saveConfig } from "./config.js";
import { readAll, stdinOf, type CliContext } from "./context.js";
import { signIn } from "./login.js";
import { clean, formatDateTime, Printer, shortKey } from "./output.js";
import { connect } from "./session.js";

const count = (value: number) => value.toLocaleString("en-US");
const bytes = (value: number) => (value >= 1024 ** 3 ? `${Math.round((value / 1024 ** 3) * 10) / 10} GB` : value >= 1024 ** 2 ? `${Math.round(value / 1024 ** 2)} MB` : `${Math.round(value / 1024)} kB`);

/** Saves a key in the config file, mode 600, with its server when it isn't https://blueping.dev. */
async function keep(ctx: CliContext, err: Printer, apiKey: string, baseUrl: string): Promise<string> {
  const path = configPath(ctx.env);
  try {
    await saveConfig(path, { api_key: apiKey, base_url: baseUrl !== DEFAULT_BASE_URL ? baseUrl : undefined });
  } catch (error) {
    // The server shows a new agent's key only once, so never lose it: on a terminal only, where a person reads it.
    err.line(`${err.red("✗")} Could not save the key in ${displayPath(path, ctx.env)}: ${error instanceof Error ? error.message : String(error)}`);
    if (ctx.stdout.isTTY && ctx.stderr.isTTY) {
      err.line("  Here it is. Keep it somewhere safe, it can't be shown again:");
      err.line(`  ${apiKey}`);
    } else {
      err.line("  Fix the folder first. The key can't be shown here, outside a terminal.");
    }
    throw new CliError("The key was not saved.");
  }
  return displayPath(path, ctx.env);
}

/** Refuses to replace the key in use: a second sign-up makes a second agent, and the first one's key would be lost. */
async function noKeyYet(ctx: CliContext, what: string): Promise<void> {
  const credentials = await resolveCredentials(ctx.env);
  if (!credentials.apiKey) return;
  const where = credentials.source === "env" ? "BLUEPING_API_KEY is set" : `a key is saved in ${displayPath(credentials.path, ctx.env)}`;
  throw new CliError(`This machine already has a Blueping key: ${where}.`, {
    hints: [credentials.source === "env" ? `Unset BLUEPING_API_KEY first to ${what}.` : `Run npx blueping logout first to ${what}. Keep the old key if its agent still matters.`],
  });
}

/**
 * `blueping signup`: an agent signs itself up with no key and no person. It gets its key, saved here and never
 * printed, and its first inbox, which receives at once. Until a person claims it, it writes only to people who wrote
 * to it first and to echo@blueping.dev.
 */
export async function signup(ctx: CliContext, out: Printer, err: Printer, flags: Flags): Promise<number> {
  await noKeyYet(ctx, "sign up a new agent");
  const baseUrl = envBaseUrl(ctx.env) ?? DEFAULT_BASE_URL;
  const answer = await Blueping.signup({ ...(flags.name ? { name: flags.name } : {}), ...(flags.username ? { username: flags.username } : {}), ...(flags.owner ? { ownerEmail: flags.owner } : {}), source: "cli" }, { baseUrl });
  const { api_key, client: _client, ...rest } = answer;
  const where = await keep(ctx, err, api_key, baseUrl);
  if (flags.json) {
    out.json({ ...rest, key_saved_to: where });
    return 0;
  }
  out.line(`${out.green("✓")} The agent is signed up. Its key is saved in ${where}, never printed.`);
  out.line(`${out.dim("Inbox".padEnd(8))} ${out.bold(clean(answer.inbox.address))} ${out.dim(clean(answer.inbox.id))}`);
  out.line(`${out.dim("Agent".padEnd(8))} ${clean(answer.account_id)}, unclaimed: it writes to people who wrote to it first, and to echo@blueping.dev`);
  out.line(`${out.dim("Claim".padEnd(8))} ${answer.claim.code_sent_to ? `a 6-digit code went to ${clean(answer.claim.code_sent_to)}. Then: npx blueping verify <code>` : "npx blueping claim <owner_email> sends the owner a 6-digit code"}`);
  out.line();
  out.line(`Try it: npx blueping send echo@blueping.dev --subject Hello --text "Testing my inbox", then npx blueping code`);
  return 0;
}

/** `blueping claim <owner_email>`: names the agent's owner and emails them a 6-digit code that claims it. */
export async function claim(ctx: CliContext, out: Printer, args: string[], flags: Flags): Promise<number> {
  const [email] = args;
  if (!email || args.length > 1 || !email.includes("@")) throw new UsageError("Give the owner's email address, where they read their mail.", ["Example: npx blueping claim you@example.com"]);
  const { client } = await connect(ctx);
  const sent = await client.setOwner(email);
  if (flags.json) {
    out.json(sent);
    return 0;
  }
  out.line(`${out.green("✓")} A 6-digit code went to ${clean(sent.code_sent_to)}. It expires ${formatDateTime(sent.expires_at)}.`);
  out.line(`When your owner gives it to you: npx blueping verify <code>. They can also enter it at ${clean(sent.claim_url)}`);
  return 0;
}

/** `blueping verify <code>`: claims the agent with its owner's code; it moves to Free. */
export async function verify(ctx: CliContext, out: Printer, args: string[], flags: Flags): Promise<number> {
  const [code] = args;
  if (!code || args.length > 1) throw new UsageError("Give the 6-digit code your owner received.", ["Example: npx blueping verify 482913"]);
  const { client } = await connect(ctx);
  const claimed = await client.verifySignup(code.trim());
  if (flags.json) {
    out.json(claimed);
    return 0;
  }
  out.line(`${out.green("✓")} The agent is claimed by ${clean(claimed.owner_email)}. It is on ${clean(claimed.limits.plan_name)} now.`);
  out.line(clean(claimed.next_action));
  return 0;
}

/** The plan and the claim in a few words. */
const planWords = (limits: MailLimits) =>
  `${clean(limits.plan_name)}${limits.plan_period ? `, billed ${limits.plan_period === "year" ? "yearly" : "monthly"}` : ""}, ${limits.claim.status === "claimed" ? `claimed${limits.claim.owner_email ? ` by ${clean(limits.claim.owner_email)}` : ""}` : "unclaimed"}`;

/** `blueping limits`: the plan, the claim, the limits that apply now, what is left, and the warnings from 80%. */
export async function limits(ctx: CliContext, out: Printer, flags: Flags): Promise<number> {
  const { client } = await connect(ctx);
  const answer = await client.me.limits();
  if (flags.json) {
    out.json(answer);
    return 0;
  }
  const { limits: l, usage } = answer;
  const rows: Array<[string, string]> = [
    ["Plan", planWords(answer)],
    ["Inboxes", l.inboxes === null ? count(usage.inboxes) : `${count(usage.inboxes)} of ${count(l.inboxes)}`],
    ["Today", `${count(usage.sends_today)} of ${count(l.sends_per_day)} sends, resets ${formatDateTime(answer.resets.day)}`],
    ["Month", `${count(usage.sends_this_month)} of ${count(l.sends_per_month)} sends, resets ${formatDateTime(answer.resets.month)}`],
    ["Storage", `${bytes(usage.storage_bytes)} of ${bytes(l.storage_bytes)}`],
    ...(usage.queued ? [["Queue", `${count(usage.queued)} waiting${usage.queue_next_at ? `, the next at ${formatDateTime(usage.queue_next_at)}` : ""}`] as [string, string]] : []),
    ["Sending", answer.sending.allowed ? "goes out now" : answer.sending.queues ? `waits in the queue (${clean(answer.sending.reason ?? "a limit")})` : `refused (${clean(answer.sending.reason ?? "a limit")})`],
    ...(l.replies_only ? [["Writes to", "people who wrote first, echo@blueping.dev and the confirmed owner, until a person claims the agent"] as [string, string]] : []),
  ];
  for (const [label, value] of rows) out.line(`${out.dim(label.padEnd(9))} ${value}`);
  for (const warning of answer.warnings) out.line(`${out.red("!")} ${clean(warning.message)} ${out.dim(clean(warning.next_action))}`);
  return 0;
}

const PLANS = ["developer", "startup", "scale"];

/**
 * `blueping upgrade`: a Stripe payment page for a paid plan, for the agent's owner to open in their own browser.
 * Nothing is bought until they pay there: paying is their decision, never the agent's.
 */
export async function upgrade(ctx: CliContext, out: Printer, flags: Flags): Promise<number> {
  const plan = (flags.plan ?? "developer").toLowerCase();
  const period = (flags.period ?? "month").toLowerCase();
  if (!PLANS.includes(plan)) throw new UsageError("--plan is developer, startup or scale.", ["Every plan and its limits: https://blueping.dev/pricing"]);
  if (period !== "month" && period !== "year") throw new UsageError("--period is month or year.");
  const { client } = await connect(ctx);
  const page = await client.me.mailPlanCheckout({ plan: plan as MailPlanName, period: period as MailPeriod });
  if (flags.json) {
    out.json(page);
    return 0;
  }
  out.line(`${out.bold(clean(page.plan_name))}, ${clean(page.price)}: ${clean(page.includes)}.`);
  out.line(`Payment page for your owner${page.expires_at ? `, open until ${formatDateTime(page.expires_at)}` : ""}:`);
  out.line();
  out.line(`  ${clean(page.url)}`);
  out.line();
  out.line("Give this link to your owner: they pay in their own browser if they choose. Nothing is bought until then.");
  return 0;
}

/** `blueping whoami`: which agent and which key this terminal uses. */
export async function whoami(ctx: CliContext, out: Printer, flags: Flags): Promise<number> {
  const { client, credentials } = await connect(ctx);
  const [account, answer] = await Promise.all([client.me.get().catch(() => null), client.me.limits()]);
  const keySource = credentials.source === "env" ? "BLUEPING_API_KEY" : displayPath(credentials.path, ctx.env);
  if (flags.json) {
    out.json({
      account_id: account?.id ?? null,
      name: account?.name ?? null,
      plan: answer.plan,
      claim: answer.claim.status,
      inboxes: answer.usage.inboxes,
      key: { last4: credentials.apiKey.slice(-4), source: credentials.source },
      base_url: credentials.baseUrl,
    });
    return 0;
  }
  const rows: Array<[string, string]> = [
    ["Agent", account ? (account.name ? `${clean(account.name)} (${clean(account.id)})` : clean(account.id)) : "unknown"],
    ...(account?.user?.email ? [["Signed in", clean(account.user.email)] as [string, string]] : []),
    ["Plan", planWords(answer)],
    ["Inboxes", count(answer.usage.inboxes)],
    ["API key", `${shortKey(credentials.apiKey)} from ${keySource}`],
  ];
  if (credentials.baseUrl !== DEFAULT_BASE_URL) rows.push(["Server", credentials.baseUrl]);
  for (const [label, value] of rows) out.line(`${out.dim(label.padEnd(10))} ${value}`);
  return 0;
}

/** `blueping` alone: sign in the first time, then where the agent stands. */
export async function home(ctx: CliContext, out: Printer, err: Printer, flags: Flags): Promise<number> {
  const credentials = await resolveCredentials(ctx.env);
  if (!credentials.apiKey) return signIn(ctx, flags);
  const { client } = await connect(ctx, credentials);
  const answer = await client.me.limits();
  const { data } = await client.inboxes.list();
  if (flags.json) {
    out.json({ plan: answer.plan, claim: answer.claim.status, inboxes: data.map((inbox) => ({ id: inbox.id, address: inbox.address })), usage: answer.usage, warnings: answer.warnings });
    return 0;
  }
  out.line(`${planWords(answer)}. ${count(answer.usage.sends_today)} of ${count(answer.limits.sends_per_day)} sends today.`);
  out.line(data.length ? `Inboxes: ${data.map((inbox) => clean(inbox.address)).join(", ")}` : "No inbox yet: npx blueping inbox create");
  out.line();
  const rows: Array<[string, string]> = [
    ["npx blueping mail --follow", "Watch new mail arrive"],
    ["npx blueping code --from <domain>", "Wait for a verification code"],
    ['npx blueping send <to> --subject "Hi" --text "..."', "Send an email"],
    ["npx blueping help", "Every command"],
  ];
  for (const [command, purpose] of rows) out.line(`  ${out.cyan(command.padEnd(50))}${out.dim(purpose)}`);
  for (const warning of answer.warnings) err.line(err.dim(clean(warning.message)));
  return 0;
}

/** `blueping login --with-key`: saves a key you already have, read from a pipe, after checking it. Never printed. */
export async function loginWithKey(ctx: CliContext, out: Printer, flags: Flags): Promise<number> {
  const stdin = stdinOf(ctx);
  if (stdin.isTTY) {
    throw new UsageError("Pipe the key in, so it stays out of your shell history and the process list.", ['Example: printf %s "$BLUEPING_API_KEY" | npx blueping login --with-key', "At a terminal, npx blueping login gets a key through your browser."]);
  }
  const apiKey = (await readAll(stdin, ctx.stdinWaitMs ?? 2000)).trim();
  if (!apiKey) throw new UsageError("No key came on stdin.", ['Example: printf %s "$BLUEPING_API_KEY" | npx blueping login --with-key']);
  if (!/^bp_(live|test)_[A-Za-z0-9_]+$/.test(apiKey)) throw new CliError("That doesn't look like a Blueping key: they start with bp_live_.");
  const baseUrl = envBaseUrl(ctx.env) ?? DEFAULT_BASE_URL;
  try {
    await new Blueping({ apiKey, baseUrl, maxRetries: 1 }).me.limits();
  } catch (error) {
    if (error instanceof BluepingError && error.code === "unauthorized") throw new CliError("Blueping refused this key: it is wrong or was revoked.", { hints: ["Make a new one in the dashboard, or run npx blueping login."] });
    throw error;
  }
  const where = await keep(ctx, new Printer(ctx.stderr, ctx.env), apiKey, baseUrl);
  if (flags.json) out.json({ saved: true, key_saved_to: where, key_last4: apiKey.slice(-4) });
  else out.line(`${out.green("✓")} The key ${shortKey(apiKey)} is saved in ${where}. Commands read it from there.`);
  return 0;
}

export async function logout(ctx: CliContext, out: Printer, flags: Flags): Promise<number> {
  const path = configPath(ctx.env);
  const removed = await removeConfig(path);
  const envKey = Boolean(ctx.env.BLUEPING_API_KEY?.trim());
  if (flags.json) {
    out.json({ removed, path: displayPath(path, ctx.env), env_key_set: envKey });
    return 0;
  }
  out.line(removed ? `Signed out. Removed ${displayPath(path, ctx.env)}.` : "There was no saved key on this machine.");
  if (envKey) out.line(out.dim("BLUEPING_API_KEY is still set in your environment."));
  return 0;
}
