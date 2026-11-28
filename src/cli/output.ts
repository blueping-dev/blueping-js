import type { Env, Output } from "./context.js";

/** Writes lines, with colors only on a terminal and never when NO_COLOR is set. */
export class Printer {
  readonly stream: Output;
  readonly color: boolean;

  constructor(stream: Output, env: Env) {
    this.stream = stream;
    if (env.NO_COLOR) this.color = false;
    else if (env.FORCE_COLOR !== undefined) this.color = env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false";
    else this.color = Boolean(stream.isTTY) && env.TERM !== "dumb";
  }

  get isTTY(): boolean {
    return Boolean(this.stream.isTTY);
  }

  line(text = ""): void {
    this.stream.write(`${text}\n`);
  }

  json(value: unknown): void {
    this.line(JSON.stringify(value, null, 2));
  }

  bold(text: string): string {
    return this.#paint(text, 1, 22);
  }

  dim(text: string): string {
    return this.#paint(text, 2, 22);
  }

  red(text: string): string {
    return this.#paint(text, 31, 39);
  }

  green(text: string): string {
    return this.#paint(text, 32, 39);
  }

  cyan(text: string): string {
    return this.#paint(text, 36, 39);
  }

  #paint(text: string, open: number, close: number): string {
    return this.color ? `\u001b[${open}m${text}\u001b[${close}m` : text;
  }
}

// C0 and C1 control characters, except tab and newline.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Makes text from the network safe to print. Anyone can email your agent, and
 * escape sequences in a message could otherwise rewrite the terminal (title, clipboard, lines).
 */
export function clean(text: string): string {
  return text.replace(CONTROL, "�");
}

const pad2 = (value: number) => String(value).padStart(2, "0");

/** "2026-11-04 21:40" in local time. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** "bp_live_...wxyz": enough to recognize a key without showing it. */
export function shortKey(key: string): string {
  return key.length > 16 ? `${key.slice(0, 8)}...${key.slice(-4)}` : "...";
}
