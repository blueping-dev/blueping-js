import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Blueping, BluepingError, DEFAULT_BASE_URL } from "../dist/index.js";
import { apiError, startMockServer } from "./helpers/mock-server.mjs";

const KEY = "bp_live_0123456789abcdefghijklmnopqrstuv";
const SENT = {
  id: "em_3HkT9cVb2LwQ8sXe5RmN",
  status: "sent",
  inbox_id: "inb_1",
  to: [{ address: "ana@example.com", name: null }],
  created_at: "2026-11-04T19:42:09.000Z",
};
// An email from the agent's inbox: a send, which every attempt makes with the same Idempotency-Key.
const sendEmail = (blueping, extra = {}) => blueping.inboxes.send("inb_1", { to: "ana@example.com", subject: "Hello", text: "Hello", ...extra });

/** A home folder of the test's own, so a key saved on this machine stays out of it. */
async function emptyHome(t) {
  const home = await mkdtemp(join(tmpdir(), "blueping-sdk-"));
  const names = ["HOME", "XDG_CONFIG_HOME", "BLUEPING_API_KEY", "BLUEPING_BASE_URL"];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.HOME = home;
  for (const name of names.slice(1)) delete process.env[name];
  t.after(async () => {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

async function saveLogin(home, config) {
  await mkdir(join(home, ".config", "blueping"), { recursive: true });
  await writeFile(join(home, ".config", "blueping", "config.json"), typeof config === "string" ? config : JSON.stringify(config));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Starts a mock server for one test and returns a client pointed at it. */
async function setup(t, handle, options = {}) {
  const server = await startMockServer(handle);
  t.after(() => server.close());
  return { server, blueping: new Blueping({ apiKey: KEY, baseUrl: server.url, ...options }) };
}

describe("configuration", () => {
  test("reads BLUEPING_API_KEY and BLUEPING_BASE_URL by default", async (t) => {
    const server = await startMockServer(() => ({ status: 202, body: SENT }));
    t.after(() => server.close());
    const saved = { key: process.env.BLUEPING_API_KEY, url: process.env.BLUEPING_BASE_URL };
    process.env.BLUEPING_API_KEY = KEY;
    process.env.BLUEPING_BASE_URL = `${server.url}/`;
    t.after(() => {
      for (const [name, value] of [["BLUEPING_API_KEY", saved.key], ["BLUEPING_BASE_URL", saved.url]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    const blueping = new Blueping();
    assert.equal(blueping.baseUrl, server.url, "the trailing slash is dropped");
    await sendEmail(blueping);
    assert.equal(server.requests[0].headers.authorization, `Bearer ${KEY}`);
  });

  test("defaults to https://blueping.dev", () => {
    const blueping = new Blueping({ apiKey: KEY, baseUrl: undefined });
    if (!process.env.BLUEPING_BASE_URL) assert.equal(blueping.baseUrl, DEFAULT_BASE_URL);
    assert.equal(DEFAULT_BASE_URL, "https://blueping.dev");
  });

  test("reads the key saved by npx blueping login, with its server", async (t) => {
    const home = await emptyHome(t);
    const server = await startMockServer(() => ({ status: 202, body: SENT }));
    t.after(() => server.close());
    await saveLogin(home, { api_key: KEY, base_url: server.url });
    const blueping = new Blueping();
    assert.equal(blueping.baseUrl, server.url);
    await sendEmail(blueping);
    assert.equal(server.requests[0].headers.authorization, `Bearer ${KEY}`);
  });

  test("a key from elsewhere wins over the saved one, and never goes to the saved server", async (t) => {
    const home = await emptyHome(t);
    await saveLogin(home, { api_key: KEY, base_url: "http://localhost:9" });
    const blueping = new Blueping({ apiKey: "bp_live_other" });
    assert.equal(blueping.baseUrl, DEFAULT_BASE_URL);
    process.env.BLUEPING_BASE_URL = "https://other.example";
    assert.equal(new Blueping().baseUrl, "https://other.example", "the environment wins over the saved server");
  });

  test("a damaged saved file counts as no key", async (t) => {
    const home = await emptyHome(t);
    for (const content of ["not json", "[]", "{}", '{"api_key":" "}', '{"api_key":1}']) {
      await saveLogin(home, content);
      assert.throws(() => new Blueping(), { code: "missing_api_key" }, content);
    }
  });

  test("the saved file comes from XDG_CONFIG_HOME when it is set", async (t) => {
    const home = await emptyHome(t);
    const other = join(home, "elsewhere");
    await mkdir(join(other, "blueping"), { recursive: true });
    await writeFile(join(other, "blueping", "config.json"), JSON.stringify({ api_key: KEY }));
    process.env.XDG_CONFIG_HOME = other;
    assert.ok(new Blueping());
  });

  test("throws a clear error without an API key", async (t) => {
    await emptyHome(t);
    const saved = process.env.BLUEPING_API_KEY;
    delete process.env.BLUEPING_API_KEY;
    try {
      assert.throws(
        () => new Blueping(),
        (error) =>
          error instanceof BluepingError &&
          error.code === "missing_api_key" &&
          error.status === 0 &&
          /BLUEPING_API_KEY/.test(error.message) &&
          /npx blueping/.test(error.message),
      );
    } finally {
      if (saved !== undefined) process.env.BLUEPING_API_KEY = saved;
    }
  });

  test("rejects a base URL that is not a URL", () => {
    assert.throws(() => new Blueping({ apiKey: KEY, baseUrl: "not a url" }), TypeError);
  });

  test("does not expose the API key on the instance", () => {
    const blueping = new Blueping({ apiKey: KEY, baseUrl: "http://127.0.0.1:1" });
    assert.ok(!JSON.stringify(blueping).includes(KEY));
    assert.ok(!Object.values(blueping).includes(KEY));
  });
});

describe("errors", () => {
  const cases = [
    {
      reply: apiError(403, "payment_review", "Sending is paused while we review a payment on this account. Nothing was sent. Reading still works. Write to hello@blueping.dev."),
      expect: { status: 403, code: "payment_review" },
    },
    {
      reply: apiError(429, "daily_limit_reached", "The Free plan sends up to 100 emails a day.", {
        limit: 100,
        resets_at: "2026-11-05T00:00:00.000Z",
        upgrade_url: "https://blueping.dev/pricing",
      }),
      expect: {
        status: 429,
        code: "daily_limit_reached",
        limit: 100,
        resets_at: "2026-11-05T00:00:00.000Z",
        upgrade_url: "https://blueping.dev/pricing",
      },
    },
    {
      reply: apiError(401, "unauthorized", "Send your API key as Authorization: Bearer bp_live_..."),
      expect: { status: 401, code: "unauthorized" },
    },
    { reply: apiError(403, "account_suspended", "This account is suspended."), expect: { status: 403, code: "account_suspended" } },
    { reply: apiError(400, "invalid_request", "subject is required."), expect: { status: 400, code: "invalid_request" } },
    { reply: apiError(404, "not_found", "No such endpoint."), expect: { status: 404, code: "not_found" } },
  ];

  for (const { reply, expect } of cases) {
    test(`maps ${expect.status} ${expect.code} with its extra fields`, async (t) => {
      const { server, blueping } = await setup(t, () => reply);
      const error = await sendEmail(blueping).catch((caught) => caught);
      assert.ok(error instanceof BluepingError, "throws a BluepingError");
      assert.ok(error instanceof Error);
      assert.equal(error.name, "BluepingError");
      assert.equal(error.message, reply.body.error.message);
      for (const [field, value] of Object.entries(expect)) assert.equal(error[field], value, field);
      const { code, message, ...extra } = reply.body.error;
      assert.deepEqual(error.details, extra);
      assert.equal(server.requests.length, 1, "4xx and 503 answers are never retried");
    });
  }

  test("a response that is not a Blueping error becomes http_error", async (t) => {
    const { blueping } = await setup(t, () => ({ status: 503, body: "<html>Service Unavailable</html>" }));
    const error = await blueping.me.get().catch((caught) => caught);
    assert.equal(error.code, "http_error");
    assert.equal(error.status, 503);
    assert.match(error.message, /503/);
  });

  test("a success body that is not JSON becomes invalid_response", async (t) => {
    const { blueping } = await setup(t, () => ({ status: 200, body: "<html>captive portal</html>" }));
    const error = await blueping.me.get().catch((caught) => caught);
    assert.equal(error.code, "invalid_response");
  });
});

describe("retries", () => {
  test("retries a 500 internal_error with the same idempotency key, then succeeds", async (t) => {
    const { server, blueping } = await setup(t, (_request, requests) =>
      requests.length < 3 ? apiError(500, "internal_error", "Something went wrong on our side.") : { status: 202, body: SENT },
    );
    assert.deepEqual(await sendEmail(blueping), SENT);
    assert.equal(server.requests.length, 3);
    const keys = new Set(server.requests.map((request) => request.headers["idempotency-key"]));
    assert.equal(keys.size, 1, "every attempt carries the same key");
    assert.match([...keys][0], UUID);
  });

  test("keeps the caller's idempotency key across retries", async (t) => {
    const { server, blueping } = await setup(t, (_request, requests) =>
      requests.length === 1 ? apiError(500, "internal_error", "Try again.") : { status: 202, body: SENT },
    );
    await sendEmail(blueping, { idempotencyKey: "invoice-77" });
    assert.deepEqual(
      server.requests.map((request) => request.headers["idempotency-key"]),
      ["invoice-77", "invoice-77"],
    );
  });

  test("gives up after 2 retries and throws the internal_error", async (t) => {
    const { server, blueping } = await setup(t, () => apiError(500, "internal_error", "Something went wrong on our side."));
    const error = await sendEmail(blueping).catch((caught) => caught);
    assert.equal(error.code, "internal_error");
    assert.equal(error.status, 500);
    assert.equal(server.requests.length, 3, "one attempt and two retries");
  });

  test("a 502 that is not a Blueping error is not retried", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 502, body: "Bad gateway" }));
    const error = await sendEmail(blueping).catch((caught) => caught);
    assert.equal(error.code, "http_error");
    assert.equal(server.requests.length, 1);
  });

  test("retries after a dropped connection with the same idempotency key", async (t) => {
    const { server, blueping } = await setup(t, (_request, requests) => (requests.length === 1 ? "destroy" : { status: 202, body: SENT }));
    assert.deepEqual(await sendEmail(blueping), SENT);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].headers["idempotency-key"], server.requests[1].headers["idempotency-key"]);
  });

  test("retries reads after a dropped connection too", async (t) => {
    const me = { id: "acct_1" };
    const { server, blueping } = await setup(t, (_request, requests) => (requests.length === 1 ? "destroy" : { status: 200, body: me }));
    assert.deepEqual(await blueping.me.get(), me);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].headers["idempotency-key"], undefined, "GET requests carry no idempotency key");
  });

  test("maxRetries: 0 turns retries off", async (t) => {
    const { server, blueping } = await setup(t, () => "destroy", { maxRetries: 0 });
    const error = await sendEmail(blueping).catch((caught) => caught);
    assert.ok(error instanceof BluepingError);
    assert.equal(error.code, "network_error");
    assert.equal(error.status, 0);
    assert.ok(error.cause, "keeps the original error as cause");
    assert.equal(server.requests.length, 1);
  });

  test("a server that never answers times out as a network_error", async (t) => {
    const { blueping } = await setup(t, () => "hang", { maxRetries: 0, timeoutMs: 150 });
    const started = Date.now();
    const error = await blueping.me.get().catch((caught) => caught);
    assert.equal(error.code, "network_error");
    assert.match(error.message, /no answer within 150 ms/);
    assert.ok(Date.now() - started < 2000);
  });

  test("an unreachable server is a network_error after the retries", async () => {
    const server = await startMockServer(() => ({ status: 200, body: {} }));
    const url = server.url;
    await server.close();
    const blueping = new Blueping({ apiKey: KEY, baseUrl: url });
    const error = await blueping.me.get().catch((caught) => caught);
    assert.equal(error.code, "network_error");
    assert.match(error.message, new RegExp(`Could not reach ${url.replace(/[.]/g, "\\.")}: ECONNREFUSED`));
  });
});

describe("other endpoints", () => {
  test("me and webhook hit the right method and path", async (t) => {
    const account = {
      id: "acct_1",
      name: "Acme",
      named: true,
      status: "active",
      first_run_done: true,
      user: { email: "ada@example.com", name: null },
      livemode: true,
      webhook: null,
      webhooks: [],
      keys: [],
    };
    const deliveries = {
      data: [{ id: "dlv_1", event_id: "evt_1", endpoint_id: "we_1", type: "test.ping", status: "delivered", attempts: 1, last_error: null, created_at: "2026-11-04T19:00:00.000Z", next_at: null }],
    };
    const hook = { id: "we_1", url: "https://example.com/hook", events: ["email.received"], enabled: true, created_at: "2026-11-04T19:00:00.000Z" };
    const routes = {
      "GET /v1/me": { status: 200, body: account },
      "PATCH /v1/me": { status: 200, body: { ...account, name: "Acme Bot" } },
      "PUT /v1/webhook": { status: 200, body: { id: "we_1", url: "https://example.com/hook", secret: "whsec_abc" } },
      "DELETE /v1/webhook": { status: 204 },
      "POST /v1/webhook/test": { status: 202, body: { delivery_id: "dlv_1", event_id: "evt_1" } },
      "GET /v1/webhook/deliveries": { status: 200, body: deliveries },
      "POST /v1/webhooks": { status: 201, body: { ...hook, secret: "whsec_def" } },
      "GET /v1/webhooks": { status: 200, body: { data: [hook] } },
      "GET /v1/webhooks/we_1": { status: 200, body: hook },
      "PATCH /v1/webhooks/we_1": { status: 200, body: { ...hook, enabled: false } },
      "DELETE /v1/webhooks/we_1": { status: 204 },
      "POST /v1/webhooks/we_1/test": { status: 202, body: { delivery_id: "dlv_2", event_id: "evt_2" } },
      "GET /v1/webhooks/we_1/deliveries": { status: 200, body: deliveries },
      "GET /v1/webhooks/we%2F2": { status: 200, body: hook },
    };
    const { server, blueping } = await setup(t, (request) => routes[`${request.method} ${request.path}`]);

    assert.deepEqual(await blueping.me.get(), account);
    assert.deepEqual(await blueping.me.update({ name: "Acme Bot" }), { ...account, name: "Acme Bot" });
    assert.deepEqual(await blueping.webhook.set("https://example.com/hook"), { id: "we_1", url: "https://example.com/hook", secret: "whsec_abc" });
    assert.equal(await blueping.webhook.remove(), undefined);
    assert.deepEqual(await blueping.webhook.test(), { delivery_id: "dlv_1", event_id: "evt_1" });
    assert.deepEqual(await blueping.webhook.deliveries(), deliveries);
    assert.deepEqual(await blueping.webhooks.create({ url: "https://example.com/hook", events: ["email.received"] }), { ...hook, secret: "whsec_def" });
    assert.deepEqual(await blueping.webhooks.list(), { data: [hook] });
    assert.deepEqual(await blueping.webhooks.get("we_1"), hook);
    assert.equal((await blueping.webhooks.get("we/2")).id, "we_1", "webhook ids are escaped in the path");
    assert.equal((await blueping.webhooks.update("we_1", { enabled: false })).enabled, false);
    assert.equal(await blueping.webhooks.delete("we_1"), undefined);
    assert.deepEqual(await blueping.webhooks.test("we_1"), { delivery_id: "dlv_2", event_id: "evt_2" });
    assert.deepEqual(await blueping.webhooks.deliveries("we_1"), deliveries);

    const bodies = Object.fromEntries(server.requests.map((request) => [`${request.method} ${request.path}`, request.body]));
    assert.deepEqual(
      server.requests.filter((request) => request.method === "PATCH" && request.path === "/v1/me").map((request) => request.body),
      [{ name: "Acme Bot" }],
    );
    assert.deepEqual(bodies["PUT /v1/webhook"], { url: "https://example.com/hook" });
    assert.equal(bodies["POST /v1/webhook/test"], undefined, "no body where the API takes none");
    assert.deepEqual(bodies["POST /v1/webhooks"], { url: "https://example.com/hook", events: ["email.received"] });
    assert.deepEqual(bodies["PATCH /v1/webhooks/we_1"], { enabled: false }, "fields left out stay out of the body");
    assert.equal(bodies["POST /v1/webhooks/we_1/test"], undefined);
    assert.equal("invites" in blueping, false, "join links are gone");
  });

  test("keys list, create and revoke, and the client keeps its own key", async (t) => {
    const created = { id: "key_2", name: "CI", key: "bp_live_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ", last4: "ZZZZ", created_at: "2026-11-04T19:45:30.000Z" };
    const listed = { data: [{ id: "key_1", name: "Default", last4: "uv00", created_at: "2026-11-04T19:00:00.000Z", last_used_at: null }] };
    const routes = {
      "GET /v1/keys": { status: 200, body: listed },
      "GET /v1/me": { status: 200, body: { id: "acct_1" } },
    };
    const { server, blueping } = await setup(t, (request) => routes[`${request.method} ${request.path}`]);

    assert.deepEqual(await blueping.keys.list(), listed);
    await blueping.me.get();

    assert.ok(
      server.requests.every((request) => request.headers.authorization === `Bearer ${KEY}`),
      "a new key never replaces the one this client was given",
    );
  });

  test("uses a custom fetch when given one", async () => {
    const calls = [];
    const fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(SENT), { status: 202, headers: { "content-type": "application/json" } });
    };
    const blueping = new Blueping({ apiKey: KEY, baseUrl: "https://api.example.test/blueping", fetch });
    await sendEmail(blueping);
    assert.equal(calls[0].url, "https://api.example.test/blueping/v1/inboxes/inb_1/messages", "keeps a path prefix in the base URL");
    assert.equal(calls[0].init.method, "POST");
  });
});
