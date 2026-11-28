// End-to-end run against a local Blueping dev server (wrangler dev with GOOGLE_MOCK=true).
// Opt-in: set BLUEPING_INTEGRATION_URL, for example http://localhost:8795, to the server to use.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { Blueping } from "../dist/index.js";
import { run } from "../dist/cli/run.js";

const BASE = process.env.BLUEPING_INTEGRATION_URL?.replace(/\/+$/, "") ?? "";

async function devServerAnswers() {
  if (!BASE) return false;
  try {
    const response = await fetch(`${BASE}/llms.txt`, { signal: AbortSignal.timeout(10_000) });
    return response.ok;
  } catch {
    return false;
  }
}

const up = await devServerAnswers();
const skip = !BASE ? "set BLUEPING_INTEGRATION_URL to run it" : !up && `no Blueping dev server at ${BASE}`;

/** Every name=value pair a response sets, ready for a Cookie header. */
function cookiesOf(response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

/** Signs in through the GOOGLE_MOCK pages, like a browser would, and returns the session cookie. */
async function browserSession(email, next) {
  const redirects = (response) => response.status >= 300 && response.status < 400;
  const start = await fetch(`${BASE}/auth/google?next=${encodeURIComponent(next)}`, { redirect: "manual" });
  assert.ok(redirects(start), `the Google sign-in starts (${start.status})`);
  const state = new URL(start.headers.get("location"), BASE).searchParams.get("state");
  assert.ok(state, "the mock Google page gets the state");
  const callback = await fetch(
    `${BASE}/auth/google/callback?code=${encodeURIComponent(`mock:${email}`)}&state=${encodeURIComponent(state)}`,
    { redirect: "manual", headers: { cookie: cookiesOf(start) } },
  );
  assert.ok(redirects(callback), `the callback signs in and redirects (${callback.status})`);
  const session = /bp_session=[^;]+/.exec(cookiesOf(callback))?.[0];
  assert.ok(session, "the callback sets the session cookie");
  return session;
}

describe("integration with a local dev server", { skip }, () => {
  const email = `blueping-js-${Date.now()}@example.com`;
  const state = { dir: "", configHome: "", key: "", blueping: /** @type {Blueping | undefined} */ (undefined) };

  after(async () => {
    if (state.dir) await rm(state.dir, { recursive: true, force: true });
  });

  test("the CLI gets a key once the sign-in is approved in the browser", async () => {
    state.dir = await mkdtemp(join(tmpdir(), "blueping-integration-"));
    state.configHome = join(state.dir, "config");
    let output = "";
    let announce;
    const shown = new Promise((resolve) => (announce = resolve));
    // At a terminal, where a plain login waits. Without one it would start and return.
    const stdout = {
      isTTY: true,
      write(chunk) {
        output += chunk;
        const match = /(https?:\/\/\S+)\/cli\/([A-Z]{4}-[A-Z]{4})/.exec(output);
        if (match) announce({ origin: new URL(match[1]).origin, code: match[2] });
        return true;
      },
    };
    const stderr = { write: (chunk) => process.stderr.write(chunk) };
    // Stops the CLI if the browser side fails, instead of letting it wait 15 minutes.
    const cancel = new AbortController();
    const exit = run(["login"], {
      env: { HOME: join(state.dir, "home"), XDG_CONFIG_HOME: state.configHome, BLUEPING_BASE_URL: BASE, NO_COLOR: "1" },
      stdout,
      stderr,
      platform: "linux",
      loginPollMs: 250,
      signal: cancel.signal,
    });
    try {
      const { origin, code } = await shown;
      const session = await browserSession(email, `/cli/${code}`);
      const page = await fetch(`${BASE}/cli/${code}`, { headers: { cookie: session } });
      assert.equal(page.status, 200);
      assert.match(await page.text(), new RegExp(code), "the approval page shows the code");
      const approve = await fetch(`${BASE}/cli/${code}/approve`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: session, origin, "content-type": "application/x-www-form-urlencoded" },
        body: "",
      });
      assert.ok(approve.status < 400, `approve answered ${approve.status}`);
    } catch (error) {
      cancel.abort();
      await exit;
      throw error;
    }
    assert.equal(await exit, 0);
    assert.match(output, /You're in/);
    assert.match(output, /npx blueping inbox create/, "says how to get the first inbox");

    const config = JSON.parse(await readFile(join(state.configHome, "blueping", "config.json"), "utf8"));
    assert.match(config.api_key, /^bp_live_[A-Za-z0-9]{32}$/);
    assert.equal(config.base_url, BASE);
    state.key = config.api_key;
    state.blueping = new Blueping({ apiKey: config.api_key, baseUrl: BASE });
    const account = await state.blueping.me.get();
    assert.equal(account.user.email, email);
    assert.equal("phone" in account, false, "no phone verification");
    assert.ok(account.keys.some((key) => key.name?.includes("npx blueping")), "the approved key is named after this terminal");
  });

  test("the CLI lists the inboxes with the saved key", async (t) => {
    if (!state.blueping) return t.skip("sign-in failed");
    let out = "";
    let err = "";
    const code = await run(["inboxes", "--json"], {
      env: { HOME: join(state.dir, "home"), XDG_CONFIG_HOME: state.configHome, NO_COLOR: "1" },
      stdout: { write: (chunk) => (out += chunk) },
      stderr: { write: (chunk) => (err += chunk) },
    });
    assert.equal(code, 0, err);
    assert.ok(Array.isArray(JSON.parse(out).data));
  });

  test("keys: the account's keys are listed", async (t) => {
    const { blueping } = state;
    if (!blueping) return t.skip("sign-in failed");
    assert.ok((await blueping.keys.list()).data.length > 0);
  });
});
