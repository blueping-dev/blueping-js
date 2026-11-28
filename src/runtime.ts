// Helpers that behave the same on Node 18+, Bun, Deno and Cloudflare Workers.
// Nothing here imports a Node module up front, so the library bundles for any runtime.

type EnvSource = {
  process?: { env?: Record<string, string | undefined>; getBuiltinModule?(id: string): unknown };
  Deno?: { env?: { get(name: string): string | undefined } };
};

/** Reads an environment variable. Returns undefined where there is no environment, as on Workers. */
export function readEnv(name: string): string | undefined {
  const runtime = globalThis as EnvSource;
  try {
    const value = runtime.process?.env?.[name] ?? runtime.Deno?.env?.get(name);
    return value?.trim() || undefined;
  } catch {
    // Deno throws when the script may not read the environment.
    return undefined;
  }
}

/**
 * The key and server `npx blueping login` saved, on a runtime that can read the file at once: Node
 * 20.16 and 22.3 or later. Undefined anywhere else, as on Workers, and when nothing usable is saved.
 */
export function savedLogin(): { apiKey: string; baseUrl?: string } | undefined {
  try {
    const { process: host } = globalThis as EnvSource;
    const fs = host?.getBuiltinModule?.("node:fs") as typeof import("node:fs") | undefined;
    const os = host?.getBuiltinModule?.("node:os") as typeof import("node:os") | undefined;
    if (!fs || !os) return undefined;
    const folder = readEnv("XDG_CONFIG_HOME") ?? `${readEnv("HOME") ?? os.homedir()}/.config`;
    const data: unknown = JSON.parse(fs.readFileSync(`${folder}/blueping/config.json`, "utf8"));
    if (!isRecord(data) || typeof data.api_key !== "string" || !data.api_key.trim()) return undefined;
    return { apiKey: data.api_key.trim(), ...(typeof data.base_url === "string" && data.base_url ? { baseUrl: data.base_url } : {}) };
  } catch {
    // No file, a damaged one, or a runtime that may not read it: as if nothing were saved.
    return undefined;
  }
}

let nodeWebCrypto: Promise<Crypto> | undefined;

/** Web Crypto is global everywhere except Node 18, which keeps it in node:crypto. */
export function webCrypto(): Promise<Crypto> {
  const global = (globalThis as { crypto?: Crypto }).crypto;
  if (global?.subtle) return Promise.resolve(global);
  // A specifier in a variable keeps bundlers for Workers and browsers from resolving it.
  const specifier = "node:crypto";
  nodeWebCrypto ??= import(/* webpackIgnore: true */ /* @vite-ignore */ specifier).then(
    (module: { webcrypto: Crypto }) => module.webcrypto,
  );
  return nodeWebCrypto;
}

/** Waits for `ms` milliseconds. Resolves false instead of true when the signal aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** A short reason for a failed fetch. Node keeps the real one (ECONNREFUSED, ENOTFOUND) in error.cause. */
export function describeNetworkError(error: unknown): string {
  const inner = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  if (typeof inner?.code === "string") return inner.code;
  if (typeof inner?.message === "string" && inner.message) return inner.message;
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
