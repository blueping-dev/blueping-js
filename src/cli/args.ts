/** An error the CLI explains in plain words, with optional hints on the next lines. */
export class CliError extends Error {
  readonly exitCode: number;
  readonly hints: string[];

  constructor(message: string, options: { exitCode?: number; hints?: string[] } = {}) {
    super(message);
    this.exitCode = options.exitCode ?? 1;
    this.hints = options.hints ?? [];
  }
}

/** A command typed the wrong way. Exits with status 2. */
export class UsageError extends CliError {
  constructor(message: string, hints: string[] = []) {
    super(message, { exitCode: 2, hints });
  }
}

export interface Flags {
  json: boolean;
  follow: boolean;
  help: boolean;
  version: boolean;
  /** login: start a sign-in and return, for agents and scripts. */
  start: boolean;
  /** login: wait up to a minute for a sign-in started with --start. */
  check: boolean;
  /** login: print the link without opening a browser. */
  noBrowser: boolean;
  /** login: save a key read from stdin instead of signing in through the browser. */
  withKey: boolean;
  /** mail: list the held messages too. */
  held: boolean;
  /** reply: to everyone in To and Cc too. */
  all: boolean;
  /** mail: how many messages, 1 to 100. */
  limit?: number | undefined;
  /** code: seconds to wait, 0 to 60. mail --follow: seconds each check waits. */
  wait?: number | undefined;
  inbox?: string | undefined;
  from?: string | undefined;
  since?: string | undefined;
  subject?: string | undefined;
  text?: string | undefined;
  html?: string | undefined;
  cc: string[];
  bcc: string[];
  name?: string | undefined;
  username?: string | undefined;
  owner?: string | undefined;
  clientId?: string | undefined;
  plan?: string | undefined;
  period?: string | undefined;
  events?: string | undefined;
  secretFile?: string | undefined;
  idempotencyKey?: string | undefined;
}

export interface ParsedArgs {
  command: string | undefined;
  args: string[];
  flags: Flags;
  /** The options the command line used, as typed, so a command can refuse one it doesn't take. */
  given: string[];
}

type Switch = "json" | "follow" | "help" | "version" | "start" | "check" | "noBrowser" | "withKey" | "held" | "all";
type Text = "inbox" | "from" | "since" | "subject" | "text" | "html" | "name" | "username" | "owner" | "clientId" | "plan" | "period" | "events" | "secretFile" | "idempotencyKey";

const SWITCHES: Record<string, Switch> = {
  "--json": "json",
  "--follow": "follow",
  "-f": "follow",
  "--help": "help",
  "-h": "help",
  "--version": "version",
  "-v": "version",
  "--start": "start",
  "--check": "check",
  "--no-browser": "noBrowser",
  "--with-key": "withKey",
  "--held": "held",
  "--all": "all",
};

const TEXTS: Record<string, Text> = {
  "--inbox": "inbox",
  "-i": "inbox",
  "--from": "from",
  "--since": "since",
  "--subject": "subject",
  "-s": "subject",
  "--text": "text",
  "-t": "text",
  "--html": "html",
  "--name": "name",
  "--username": "username",
  "--owner": "owner",
  "--client-id": "clientId",
  "--plan": "plan",
  "--period": "period",
  "--events": "events",
  "--secret-file": "secretFile",
  "--idempotency-key": "idempotencyKey",
};

const LISTS: Record<string, "cc" | "bcc"> = { "--cc": "cc", "--bcc": "bcc" };
const NUMBERS: Record<string, { flag: "limit" | "wait"; min: number; max: number; words: string }> = {
  "--limit": { flag: "limit", min: 1, max: 100, words: "--limit takes a whole number from 1 to 100." },
  "-n": { flag: "limit", min: 1, max: 100, words: "--limit takes a whole number from 1 to 100." },
  "--wait": { flag: "wait", min: 0, max: 60, words: "--wait takes a number of seconds from 0 to 60." },
};

/** Splits argv into a command, its arguments and the flags. Everything after -- is an argument. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags: Flags = { json: false, follow: false, help: false, version: false, start: false, check: false, noBrowser: false, withKey: false, held: false, all: false, cc: [], bcc: [] };
  const positionals: string[] = [];
  const given: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    const [name = "", inline] = arg.startsWith("--") && arg.includes("=") ? splitOnce(arg, "=") : [arg, undefined];
    const switchName = SWITCHES[name];
    if (switchName) {
      if (inline !== undefined) throw new UsageError(`${name} does not take a value.`);
      flags[switchName] = true;
      given.push(name);
      continue;
    }
    const valued = TEXTS[name] ?? LISTS[name] ?? NUMBERS[name];
    if (valued) {
      const value = inline ?? argv[++i];
      // `--subject --text Hi` forgot the subject: the next word is an option, not a value. "-" alone and "-5" are values.
      if (value === undefined || (inline === undefined && (value.startsWith("--") || isOption(value)))) {
        throw new UsageError(`${name} takes a value.`);
      }
      given.push(name);
      const number = NUMBERS[name];
      if (number) {
        const parsed = Number(value);
        if (!value.trim() || !Number.isInteger(parsed) || parsed < number.min || parsed > number.max) throw new UsageError(number.words);
        flags[number.flag] = parsed;
        continue;
      }
      const list = LISTS[name];
      if (list) {
        flags[list].push(...value.split(",").map((item) => item.trim()).filter(Boolean));
        continue;
      }
      flags[TEXTS[name] as Text] = value;
      continue;
    }
    // "-5 degrees" is text, "--force" is a typo.
    if (/^--?[a-zA-Z]/.test(arg)) {
      throw new UsageError(`Unknown option ${arg}.`, ["Run npx blueping help to see the options."]);
    }
    positionals.push(arg);
  }
  const [command, ...args] = positionals;
  return { command, args, flags, given };
}

const isOption = (word: string) => word in SWITCHES || word in TEXTS || word in LISTS || word in NUMBERS;

function splitOnce(text: string, separator: string): [string, string] {
  const index = text.indexOf(separator);
  return [text.slice(0, index), text.slice(index + separator.length)];
}

// The canonical name of an option, so "-n" and "--limit" count as one.
const CANONICAL: Record<string, string> = { "-f": "--follow", "-h": "--help", "-v": "--version", "-i": "--inbox", "-s": "--subject", "-t": "--text", "-n": "--limit" };

/**
 * Refuses an option the command doesn't take, so a typo such as `send --sbject` or `mail --wait` on the wrong
 * command fails loudly instead of being ignored. --json and --help go with every command.
 */
export function allowOnly(parsed: ParsedArgs, label: string, allowed: readonly string[]): void {
  const ok = new Set(["--json", "--help", ...allowed]);
  for (const option of parsed.given) {
    const name = CANONICAL[option] ?? option;
    if (!ok.has(name)) throw new UsageError(`${name} doesn't go with blueping ${label}.`, ["Run npx blueping help to see each command's options."]);
  }
}
