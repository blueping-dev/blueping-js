import { Blueping } from "../client.js";
import type { Inbox } from "../types.js";
import { CliError } from "./args.js";
import { resolveCredentials, type Credentials } from "./config.js";
import { readAll, stdinOf, type CliContext } from "./context.js";
import { loginCommand } from "./login.js";

export interface Session {
  client: Blueping;
  credentials: Credentials & { apiKey: string };
}

/** The signed-in client: BLUEPING_API_KEY first, then the saved key. */
export async function connect(ctx: CliContext, resolved?: Credentials): Promise<Session> {
  const credentials = resolved ?? (await resolveCredentials(ctx.env));
  const { apiKey } = credentials;
  if (!apiKey) {
    throw new CliError("No Blueping key on this machine.", {
      hints: [`An agent signs itself up with: npx blueping signup. A person runs ${loginCommand(ctx)}. Or set BLUEPING_API_KEY.`],
    });
  }
  return {
    client: new Blueping({ apiKey, baseUrl: credentials.baseUrl }),
    credentials: { ...credentials, apiKey },
  };
}

/**
 * The inbox a command acts on: --inbox as an id (inb_...), a whole address or a username; without it, the agent's
 * first inbox, oldest first, as the API lists them.
 */
export async function pickInbox(client: Blueping, wanted: string | undefined): Promise<Inbox> {
  const asked = wanted?.trim();
  if (asked?.startsWith("inb_")) return client.inboxes.get(asked);
  const { data } = await client.inboxes.list();
  if (!asked) {
    const first = data[0];
    if (!first) throw new CliError("This agent has no inbox yet.", { hints: ["Make one with: npx blueping inbox create"] });
    return first;
  }
  const name = asked.toLowerCase();
  const found = data.find((inbox) => inbox.address.toLowerCase() === name || inbox.username.toLowerCase() === name);
  if (!found) throw new CliError(`No inbox of this agent is "${asked}".`, { hints: ["See them with: npx blueping inboxes"] });
  return found;
}

// How long a command waits for piped text it wasn't told to wait for.
const STDIN_WAIT_MS = 2000;

/** --text, or what is piped in: "-" waits for it, nothing waits a moment, a terminal gives nothing. */
export async function textOrStdin(ctx: CliContext, text: string | undefined): Promise<string> {
  if (text !== undefined && text !== "-") return text;
  const stdin = stdinOf(ctx);
  if (stdin.isTTY) return "";
  return (await readAll(stdin, text === "-" ? undefined : (ctx.stdinWaitMs ?? STDIN_WAIT_MS))).replace(/\r?\n$/, "");
}
