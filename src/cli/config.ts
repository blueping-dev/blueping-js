import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DEFAULT_BASE_URL } from "../client.js";
import { isRecord } from "../runtime.js";
import type { Env } from "./context.js";

export interface SavedConfig {
  api_key: string;
  /** Only set when the key belongs to another server than https://blueping.dev, such as a local one. */
  base_url?: string | undefined;
}

export interface Credentials {
  apiKey: string | undefined;
  baseUrl: string;
  /** Where the key came from. */
  source: "env" | "config" | undefined;
  /** The config file, whether or not it exists. */
  path: string;
}

const homeOf = (env: Env) => env.HOME?.trim() || homedir();

/** $XDG_CONFIG_HOME/blueping/config.json, or ~/.config/blueping/config.json. */
export function configPath(env: Env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || join(homeOf(env), ".config");
  return join(base, "blueping", "config.json");
}

/** The path with the home folder written as ~. */
export function displayPath(path: string, env: Env): string {
  const home = homeOf(env);
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

export function envBaseUrl(env: Env): string | undefined {
  return env.BLUEPING_BASE_URL?.trim().replace(/\/+$/, "") || undefined;
}

export async function readConfig(path: string): Promise<SavedConfig | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const data: unknown = JSON.parse(text);
    if (isRecord(data) && typeof data.api_key === "string" && data.api_key.trim()) {
      return {
        api_key: data.api_key.trim(),
        base_url: typeof data.base_url === "string" && data.base_url ? data.base_url : undefined,
      };
    }
  } catch {
    // A damaged file counts as signed out. The next login replaces it.
  }
  return undefined;
}

/** Writes a file only its owner can read (mode 600), replacing any previous one at once. */
async function writePrivate(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

export const saveConfig = (path: string, config: SavedConfig): Promise<void> => writePrivate(path, config);

/** A sign-in started with --start, waiting for --check. The poll token is a secret: it collects the key. */
export interface PendingLogin {
  poll_token: string;
  user_code: string;
  verification_url: string;
  interval: number;
  expires_at: string | number | undefined;
  base_url: string;
}

export const pendingLoginPath = (env: Env): string => join(dirname(configPath(env)), "login.json");
export const savePendingLogin = (path: string, login: PendingLogin): Promise<void> => writePrivate(path, login);

export async function readPendingLogin(path: string): Promise<PendingLogin | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    if (isRecord(data) && typeof data.poll_token === "string" && typeof data.base_url === "string") return data as unknown as PendingLogin;
  } catch {
    // Missing or damaged: as if no sign-in had started.
  }
  return undefined;
}

export async function removeConfig(path: string): Promise<boolean> {
  try {
    await rm(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** BLUEPING_API_KEY wins over the saved key, and BLUEPING_BASE_URL over the saved server. */
export async function resolveCredentials(env: Env): Promise<Credentials> {
  const path = configPath(env);
  const baseFromEnv = envBaseUrl(env);
  const keyFromEnv = env.BLUEPING_API_KEY?.trim();
  if (keyFromEnv) return { apiKey: keyFromEnv, baseUrl: baseFromEnv ?? DEFAULT_BASE_URL, source: "env", path };
  const saved = await readConfig(path);
  if (saved) {
    return { apiKey: saved.api_key, baseUrl: baseFromEnv ?? saved.base_url ?? DEFAULT_BASE_URL, source: "config", path };
  }
  return { apiKey: undefined, baseUrl: baseFromEnv ?? DEFAULT_BASE_URL, source: undefined, path };
}
