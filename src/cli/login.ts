// Getting a key from a terminal: you approve this device in the browser, then the CLI collects the key.
import { DEFAULT_BASE_URL } from "../client.js";
import { BluepingError, errorFromResponse } from "../errors.js";
import { describeNetworkError, isRecord, sleep } from "../runtime.js";
import { VERSION } from "../version.js";
import { CliError, type Flags } from "./args.js";
import { configPath, displayPath, envBaseUrl, pendingLoginPath, readPendingLogin, removeConfig, saveConfig, savePendingLogin } from "./config.js";
import type { CliContext } from "./context.js";
import { clean, Printer } from "./output.js";

/** The answer to POST /cli/sessions. */
interface CliSession {
  /** The code the approval page shows, such as "WDJB-MJHT". */
  user_code: string;
  verification_url: string;
  /** Secret: whoever holds it collects the key. Never printed. */
  poll_token: string;
  /** Seconds to wait between checks. */
  interval: number;
  expires_at: string | number | undefined;
}

type Outcome =
  | { status: "approved"; apiKey: string }
  | { status: "denied" | "expired" | "collected" | "missing" | "cancelled" | "pending" };

const REQUEST_LIFETIME_MS = 10 * 60_000;
// How long one --check waits before saying "pending".
const CHECK_WAIT_MS = 60_000;
const USER_AGENT = `blueping-cli/${VERSION}`;

/** What to run for a key: at a terminal it waits, anywhere else it has to start and return. */
export const loginCommand = (ctx: CliContext): string => (ctx.stdout.isTTY ? "npx blueping login" : "npx blueping login --start");

/**
 * `blueping login` and a bare `blueping`. The wait needs someone watching it. Without a terminal it
 * would block a tool call until it times out and the poll token dies with it, and JSON can't carry a
 * wait: both start the sign-in and return. The browser opens from a pipe only when --start asks for it.
 */
export function signIn(ctx: CliContext, flags: Flags): Promise<number> {
  const attended = Boolean(ctx.stdout.isTTY);
  if (!flags.start && !flags.json && attended) return login(ctx);
  return startLogin(ctx, { ...flags, noBrowser: flags.noBrowser || (!flags.start && !attended) });
}

export async function login(ctx: CliContext): Promise<number> {
  const out = new Printer(ctx.stdout, ctx.env);
  const err = new Printer(ctx.stderr, ctx.env);
  const baseUrl = envBaseUrl(ctx.env) ?? DEFAULT_BASE_URL;
  const session = await startSession(baseUrl, `npx blueping on ${osName(ctx.platform)}`);

  // Only ever hand an http(s) link to the system, whatever the server answered.
  const open = canOpenBrowser(ctx, out) && isWebLink(session.verification_url);
  showRequest(out, session, open);
  if (open) ctx.openUrl(session.verification_url);

  const outcome = await waitForApproval(ctx, err, baseUrl, session);
  switch (outcome.status) {
    case "approved":
      return finish(ctx, out, err, baseUrl, outcome.apiKey);
    case "cancelled":
      return 130;
    case "denied":
      throw new CliError("The sign-in was denied in the browser.", { hints: ["Run npx blueping login to try again."] });
    case "pending":
    case "expired":
      throw new CliError("The sign-in request expired before it was approved.", {
        hints: ["Run npx blueping login to get a new code."],
      });
    case "collected":
      throw new CliError("The key for this sign-in was already collected, so it can't be shown again.", {
        hints: ["Run npx blueping login to get a new one."],
      });
    case "missing":
      throw new CliError("Blueping lost track of this sign-in.", { hints: ["Run npx blueping login to start again."] });
  }
}

/**
 * `login --start`: starts a sign-in and returns at once, so an agent can show the link to its user.
 * The poll token stays in a private file for `login --check`, and never reaches the output.
 */
export async function startLogin(ctx: CliContext, flags: Flags): Promise<number> {
  const out = new Printer(ctx.stdout, ctx.env);
  const baseUrl = envBaseUrl(ctx.env) ?? DEFAULT_BASE_URL;
  const session = await startSession(baseUrl, `${ctx.env.BLUEPING_CLIENT?.trim() || "npx blueping"} on ${osName(ctx.platform)}`);
  await savePendingLogin(pendingLoginPath(ctx.env), { ...session, base_url: baseUrl });
  const open = !flags.noBrowser && canOpenUnattended(ctx) && isWebLink(session.verification_url);
  if (open) ctx.openUrl(session.verification_url);
  if (flags.json) {
    out.json({ verification_url: session.verification_url, user_code: session.user_code, expires_at: session.expires_at, browser_opened: open });
    return 0;
  }
  out.line("Open this link and check that the page shows this code:");
  out.line();
  out.line(`  ${clean(session.verification_url)}`);
  out.line(`  ${clean(session.user_code)}`);
  out.line();
  if (open) out.line("The browser should be open on that page.");
  out.line("Then run: npx blueping login --check");
  return 0;
}

/**
 * `login --check`: waits up to a minute for a sign-in started with --start, then prints where it
 * stands: pending, approved, denied or expired. The key goes to the config file, never to the output.
 */
export async function checkLogin(ctx: CliContext, flags: Flags): Promise<number> {
  const out = new Printer(ctx.stdout, ctx.env);
  const err = new Printer(ctx.stderr, ctx.env);
  const path = pendingLoginPath(ctx.env);
  const pending = await readPendingLogin(path);
  if (!pending) {
    throw new CliError("No sign-in is waiting.", { hints: ["Run npx blueping login --start first."] });
  }
  const wait = Date.now() + (ctx.loginCheckMs ?? CHECK_WAIT_MS);
  const outcome = await waitForApproval(ctx, err, pending.base_url, pending, wait);
  const say = (status: string) => (flags.json ? out.json({ status }) : out.line(status));
  switch (outcome.status) {
    case "pending":
      say("pending");
      err.line("Still waiting for your user to approve. Run this again.");
      return 0;
    case "cancelled":
      return 130;
    case "approved": {
      const where = configPath(ctx.env);
      const customServer = pending.base_url !== DEFAULT_BASE_URL;
      await saveConfig(where, { api_key: outcome.apiKey, base_url: customServer ? pending.base_url : undefined });
      await removeConfig(path);
      say("approved");
      err.line(`Your API key is saved in ${displayPath(where, ctx.env)}. Commands read it from there.`);
      return 0;
    }
    case "denied":
    case "expired":
    case "collected":
    case "missing": {
      await removeConfig(path);
      say(outcome.status === "denied" ? "denied" : "expired");
      err.line("Run npx blueping login --start to try again.");
      return 1;
    }
  }
}

async function startSession(baseUrl: string, client: string): Promise<CliSession> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`${baseUrl}/cli/sessions`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": USER_AGENT },
      body: JSON.stringify({ client }),
      signal: AbortSignal.timeout(20_000),
    });
    body = await response.json().catch(() => undefined);
  } catch (cause) {
    throw new BluepingError({
      status: 0,
      code: "network_error",
      message: `Could not reach ${baseUrl}: ${describeNetworkError(cause)}.`,
      cause,
    });
  }
  if (!response.ok) throw errorFromResponse(response.status, response.statusText, body);
  const session = readSession(body);
  if (!session) {
    throw new CliError("Blueping sent an answer this version of the CLI doesn't understand.", {
      hints: ["Update with npx blueping@latest, or try again in a moment."],
    });
  }
  return session;
}

function showRequest(out: Printer, session: CliSession, opening: boolean): void {
  out.line();
  out.line("  Approve this sign-in in your browser:");
  out.line();
  out.line(`    ${out.cyan(clean(session.verification_url))}`);
  out.line();
  out.line("  Check that the page shows this code:");
  out.line();
  out.line(`    ${out.bold(clean(session.user_code))}`);
  out.line();
  if (opening) out.line("  Opening your browser...");
  else out.line("  Open the link in a browser on any device where you can sign in to Blueping.");
  const minutes = Math.round((expiryTime(session) - Date.now()) / 60_000);
  const lifetime = minutes > 0 ? ` The request expires in ${minutes} minute${minutes === 1 ? "" : "s"}.` : "";
  out.line(out.dim(`  Waiting for your approval.${lifetime} Press Ctrl+C to cancel.`));
}

/** Checks the request every `interval` seconds until it is approved, denied or expired. */
async function waitForApproval(ctx: CliContext, err: Printer, baseUrl: string, session: CliSession, until?: number): Promise<Outcome> {
  const pause = ctx.loginPollMs ?? session.interval * 1000;
  // The server says when the request expired. This only bounds the wait when it can't be reached,
  // generously, since this machine's clock may not match the server's.
  const deadline = until ?? Math.max(expiryTime(session), Date.now() + REQUEST_LIFETIME_MS) + 60_000;
  const url = `${baseUrl}/cli/sessions/poll`;
  let offline = false;
  while (Date.now() < deadline) {
    if (!(await sleep(pause, ctx.signal))) return { status: "cancelled" };
    let response: Response;
    let state: unknown;
    try {
      // The token travels in a header: URLs end up in logs.
      response = await fetch(url, {
        method: "POST",
        headers: { accept: "application/json", authorization: `Bearer ${session.poll_token}`, "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(15_000),
      });
      state = await response.json().catch(() => undefined);
    } catch {
      if (!offline) err.line(err.dim("  Can't reach Blueping right now. Still trying..."));
      offline = true;
      continue;
    }
    offline = false;
    if (response.status === 404) return { status: "missing" };
    // Asked to slow down, or a passing server error: try again at the next tick.
    if (response.status === 429 || response.status >= 500) continue;
    if (!response.ok) throw errorFromResponse(response.status, response.statusText, state);
    if (!isRecord(state)) continue;
    if (state.status === "approved") {
      return typeof state.api_key === "string" && state.api_key ? { status: "approved", apiKey: state.api_key } : { status: "collected" };
    }
    if (state.status === "done") return { status: "collected" };
    if (state.status === "denied" || state.status === "expired") return { status: state.status };
    // "pending", or a status this version doesn't know yet: keep waiting.
  }
  return { status: until === undefined ? "expired" : "pending" };
}

async function finish(ctx: CliContext, out: Printer, err: Printer, baseUrl: string, apiKey: string): Promise<number> {
  const path = configPath(ctx.env);
  const where = displayPath(path, ctx.env);
  const customServer = baseUrl !== DEFAULT_BASE_URL;
  try {
    await saveConfig(path, { api_key: apiKey, base_url: customServer ? baseUrl : undefined });
  } catch (error) {
    // The server shows a key only once, so never lose it.
    err.line(`${err.red("✗")} Could not save your key in ${where}: ${error instanceof Error ? error.message : String(error)}`);
    // Outside a terminal this output lands in logs and transcripts, so the key stays out of it.
    if (out.isTTY && err.isTTY) {
      err.line("  Here it is. Keep it somewhere safe, it can't be shown again:");
      err.line(`  ${apiKey}`);
    } else {
      err.line("  Fix the folder, then run npx blueping login again. The key from this sign-in can't be shown here.");
    }
    return 1;
  }
  out.line();
  out.line(`  ${out.green("✓")} You're in. Your API key is saved in ${where}`);
  out.line();
  out.line("  Give your agent its first inbox, then watch its mail arrive:");
  out.line();
  out.line(`    ${out.cyan("npx blueping inbox create")}`);
  out.line(`    ${out.cyan("npx blueping mail --follow")}`);
  out.line();
  // Agents run this command too: outside a terminal the key stays out of transcripts and logs.
  const loadKey = out.isTTY ? `export BLUEPING_API_KEY=${apiKey}` : `export BLUEPING_API_KEY=$(sed -n 's/.*"api_key": "\\(.*\\)".*/\\1/p' ${where})`;
  out.line("  Use it in your code:");
  out.line();
  out.line(`    ${loadKey}`);
  if (customServer) out.line(`    export BLUEPING_BASE_URL=${baseUrl}`);
  out.line("    npm install blueping");
  out.line();
  out.line('    import { Blueping } from "blueping";');
  out.line("    const blueping = new Blueping(); // reads BLUEPING_API_KEY");
  out.line('    const inbox = await blueping.inboxes.create({ clientId: "first" });');
  out.line('    await blueping.inboxes.send(inbox.id, { to: "echo@blueping.dev", subject: "Hello", text: "Testing my inbox" });');
  out.line();
  out.line("  Or connect Claude Code. It signs in through the browser, so no key goes in any file:");
  out.line();
  out.line(`    claude mcp add --transport http blueping ${baseUrl}/mcp`);
  out.line("    claude mcp login blueping");
  out.line();
  const envKey = ctx.env.BLUEPING_API_KEY?.trim();
  if (envKey && envKey !== apiKey) {
    out.line(out.dim("  BLUEPING_API_KEY is set in this shell, so commands use it instead of the saved key."));
    out.line();
  }
  return 0;
}

/** A browser can only open where someone sits in front of this screen. */
function canOpenBrowser(ctx: CliContext, out: Printer): boolean {
  return Boolean(out.isTTY) && canOpenUnattended(ctx);
}

/** The same without a terminal, for an agent running on its user's own machine. */
function canOpenUnattended(ctx: CliContext): boolean {
  const { env } = ctx;
  if (env.CI || env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (ctx.platform === "darwin" || ctx.platform === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

function isWebLink(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

function osName(platform: string): string {
  const names: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
  return names[platform] ?? platform;
}

/** When the request expires, in milliseconds. The API sends an ISO date; a number may be in seconds. */
function expiryTime(session: CliSession): number {
  const { expires_at } = session;
  let time = typeof expires_at === "string" ? Date.parse(expires_at) : typeof expires_at === "number" ? expires_at : NaN;
  if (time < 1e12) time *= 1000;
  return Number.isFinite(time) ? time : Date.now() + REQUEST_LIFETIME_MS;
}

function readSession(value: unknown): CliSession | undefined {
  if (
    !isRecord(value) ||
    typeof value.user_code !== "string" ||
    !value.user_code ||
    typeof value.verification_url !== "string" ||
    !value.verification_url ||
    typeof value.poll_token !== "string" ||
    !value.poll_token
  ) {
    return undefined;
  }
  const interval = typeof value.interval === "number" && Number.isFinite(value.interval) ? value.interval : 2;
  const expires = value.expires_at;
  return {
    user_code: value.user_code,
    verification_url: value.verification_url,
    poll_token: value.poll_token,
    // At least a second between checks, whatever the server says.
    interval: Math.min(Math.max(interval, 1), 60),
    expires_at: typeof expires === "string" || typeof expires === "number" ? expires : undefined,
  };
}
