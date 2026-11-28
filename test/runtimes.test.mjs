// Runs the built library on Deno and on workerd, the Cloudflare Workers runtime.
// Each test skips when that runtime is not installed on this machine.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startMockServer } from "./helpers/mock-server.mjs";

const run = promisify(execFile);
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const SECRET = "whsec_runtime_test";
const SENT = { id: "em_runtime", status: "sent", inbox_id: "inb_1", to: [{ address: "ana@example.com", name: null }], created_at: "2026-11-04T19:42:09.000Z" };

function signedEvent() {
  const body = JSON.stringify({ id: "evt_1", type: "email.suppressed", created_at: new Date().toISOString(), data: { channel: "email", suppression: { address: "ana@example.com" } } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex");
  return { body, signature: `t=${t},v1=${v1}` };
}

async function apiServer(t) {
  const server = await startMockServer((request) =>
    request.method === "POST" && request.path === "/v1/inboxes/inb_1/messages" ? { status: 202, body: SENT } : undefined,
  );
  t.after(() => server.close());
  return server;
}

const deno = await run("deno", ["--version"]).then(() => true, () => false);
// Found in a parent node_modules when this package sits in the Blueping repository.
const miniflare = await import("miniflare").catch(() => null);

describe("other runtimes", () => {
  test("Deno", { skip: !deno && "deno is not installed" }, async (t) => {
    const server = await apiServer(t);
    const { body, signature } = signedEvent();
    // A throwaway cache folder, so the test leaves nothing behind.
    const cache = await mkdtemp(join(tmpdir(), "blueping-deno-"));
    t.after(() => rm(cache, { recursive: true, force: true }));
    const script = fileURLToPath(new URL("./fixtures/deno-smoke.mjs", import.meta.url));
    const { stdout } = await run(
      "deno",
      ["run", "--no-prompt", "--no-config", `--allow-net=127.0.0.1:${server.port}`, script, server.url, body, signature, SECRET],
      { env: { PATH: process.env.PATH, DENO_DIR: cache, DENO_NO_PACKAGE_JSON: "1", DENO_NO_UPDATE_CHECK: "1", NO_COLOR: "1" } },
    );
    assert.deepEqual(JSON.parse(stdout), { type: "email.suppressed", id: "em_runtime" });
    const [request] = server.requests;
    assert.equal(request.headers.authorization, "Bearer bp_live_deno");
    assert.match(request.headers["idempotency-key"], /^[0-9a-f-]{36}$/);
  });

  test("Cloudflare Workers (workerd through Miniflare)", { skip: !miniflare && "miniflare is not installed" }, async (t) => {
    const server = await apiServer(t);
    const { body, signature } = signedEvent();
    const files = (await readdir(dist)).filter((file) => file.endsWith(".js") && file !== "cli.js");
    const worker = `
      import { Blueping, verifyWebhook } from "./index.js";
      export default {
        async fetch(request) {
          const input = await request.json();
          const event = await verifyWebhook({ rawBody: input.body, signature: input.signature, secret: input.secret });
          const blueping = new Blueping({ apiKey: "bp_live_workers", baseUrl: input.baseUrl });
          const sent = await blueping.inboxes.send("inb_1", { to: "ana@example.com", subject: "Hello", text: "Hello from Workers" });
          return Response.json({ type: event.type, id: sent.id });
        },
      };`;
    const library = await Promise.all(
      files.map(async (file) => ({ type: "ESModule", path: join(dist, file), contents: await readFile(join(dist, file), "utf8") })),
    );
    const options = {
      modulesRoot: dist,
      modules: [{ type: "ESModule", path: join(dist, "__worker.js"), contents: worker }, ...library],
      compatibilityDate: "2026-09-01",
    };
    // Miniflare 5 takes a new options shape and ships a converter from the old one.
    const mf = new miniflare.Miniflare(miniflare.convertV4MiniflareOptions ? miniflare.convertV4MiniflareOptions(options) : options);
    t.after(() => mf.dispose());
    const response = await mf.dispatchFetch("http://worker.local/", {
      method: "POST",
      body: JSON.stringify({ body, signature, secret: SECRET, baseUrl: server.url }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.deepEqual(JSON.parse(text), { type: "email.suppressed", id: "em_runtime" });
    assert.equal(server.requests[0].headers.authorization, "Bearer bp_live_workers");
  });
});
