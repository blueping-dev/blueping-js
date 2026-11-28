import { spawn } from "node:child_process";

export type Env = Record<string, string | undefined>;

/** Where the CLI writes: process.stdout and process.stderr, or fakes in tests. */
export interface Output {
  write(chunk: string): unknown;
  isTTY?: boolean | undefined;
}

/** Where the CLI reads piped message text. */
export interface Input extends AsyncIterable<unknown> {
  isTTY?: boolean | undefined;
  /** Lets go of the stream, so an open stdin doesn't keep the process alive. */
  destroy?(): unknown;
}

export interface CliContext {
  env: Env;
  stdout: Output;
  stderr: Output;
  /** Defaults to process.stdin, which is only touched when a command needs it. */
  stdin?: Input | undefined;
  platform: string;
  /** Opens a link with the system: the sign-in page, in the default browser. */
  openUrl(url: string): void;
  /** Pause between sign-in checks. By default, the interval the server asks for. */
  loginPollMs?: number | undefined;
  /** How long one `login --check` waits. By default, a minute. */
  loginCheckMs?: number | undefined;
  /** How long `send` waits for piped text it wasn't told to wait for. By default, two seconds. */
  stdinWaitMs?: number | undefined;
  /** Pause between checks for new messages with --follow. */
  followPollMs: number;
  /** Stops long-running commands. Ctrl+C does the same in a terminal. */
  signal?: AbortSignal | undefined;
}

export function createContext(overrides: Partial<CliContext> = {}): CliContext {
  return {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    platform: process.platform,
    openUrl: openWithSystem,
    followPollMs: 3000,
    ...overrides,
  };
}

export function stdinOf(ctx: CliContext): Input {
  return ctx.stdin ?? (process.stdin as unknown as Input);
}

/**
 * Reads everything piped to the CLI, as in: echo "Build passed" | blueping send me
 * With `firstChunkMs`, gives up when nothing has come by then: an agent's shell can leave stdin open
 * with nothing behind it, and waiting for its end would never return.
 */
export async function readAll(input: Input, firstChunkMs?: number): Promise<string> {
  const decoder = new TextDecoder();
  const chunks = input[Symbol.asyncIterator]();
  let text = "";
  for (let wait = firstChunkMs; ; wait = undefined) {
    const next = wait === undefined ? await chunks.next() : await within(chunks.next(), wait);
    if (!next) {
      input.destroy?.();
      return "";
    }
    if (next.done) return text + decoder.decode();
    text += typeof next.value === "string" ? next.value : decoder.decode(next.value as Uint8Array, { stream: true });
  }
}

/** The promise's value, or undefined when it takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function openWithSystem(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  const child = spawn(command, [url], { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}
