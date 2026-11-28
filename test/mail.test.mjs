import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Blueping, BluepingError, BluepingOrg, InboxOutOfScope, PermissionDenied } from "../dist/index.js";
import { apiError, startMockServer } from "./helpers/mock-server.mjs";

const KEY = "bp_live_0123456789abcdefghijklmnopqrstuv";
const INBOX = { id: "inb_4Kd9Wq1Mz5TbX2Vn7RcP", address: "acme-support@blueping.dev", username: "acme-support", display_name: "Acme Support", client_id: null, created_at: "2026-11-21T10:00:00.000Z" };
const HELD = { count: 1, reasons: { suspicious: 1, unauthenticated: 0 }, show_with: "include=held" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function setup(t, handle, options = {}) {
  const server = await startMockServer(handle);
  t.after(() => server.close());
  return { server, blueping: new Blueping({ apiKey: KEY, baseUrl: server.url, ...options }) };
}

describe("sign-up", () => {
  test("Blueping.signup posts with no key and gives a client with the new key", async (t) => {
    const server = await startMockServer((request) =>
      request.path === "/v1/signup"
        ? { status: 201, body: { api_key: "bp_live_new", account_id: "acct_1", status: "unclaimed", inbox: INBOX, limits: {}, claim: { url: "https://blueping.dev/claim?account=acct_1" }, next_action: "Save api_key now." } }
        : { status: 200, body: { data: [INBOX] } },
    );
    t.after(() => server.close());
    const answer = await Blueping.signup({ name: "Acme Support", ownerEmail: "owner@acme.example", username: "acme-support" }, { baseUrl: server.url });
    assert.equal(server.requests[0].headers.authorization, undefined, "no key goes with a sign-up");
    assert.deepEqual(server.requests[0].body, { name: "Acme Support", owner_email: "owner@acme.example", username: "acme-support" });
    assert.equal(answer.api_key, "bp_live_new");
    assert.equal(answer.inbox.address, "acme-support@blueping.dev");
    await answer.client.inboxes.list();
    assert.equal(server.requests[1].headers.authorization, "Bearer bp_live_new");
  });

  test("a refused sign-up throws its code, with retry_after", async (t) => {
    const server = await startMockServer(() => apiError(429, "signup_limited", "Too many sign-ups.", { next_action: "Try again later.", retry_after: 120 }));
    t.after(() => server.close());
    await assert.rejects(Blueping.signup({}, { baseUrl: server.url }), (error) => error instanceof BluepingError && error.code === "signup_limited" && error.retry_after === 120 && error.details.next_action === "Try again later.");
    assert.equal(server.requests.length, 1, "never retried: a second call would make a second agent");
  });

  test("verifySignup and setOwner post the code and the owner", async (t) => {
    const { server, blueping } = await setup(t, (request) => ({ status: 200, body: request.path === "/v1/signup/verify" ? { status: "claimed" } : { code_sent_to: "owner@acme.example" } }));
    assert.equal((await blueping.verifySignup("482913")).status, "claimed");
    assert.equal((await blueping.setOwner("owner@acme.example")).code_sent_to, "owner@acme.example");
    assert.deepEqual(server.requests.map((request) => [request.path, request.body]), [
      ["/v1/signup/verify", { code: "482913" }],
      ["/v1/signup/owner", { owner_email: "owner@acme.example" }],
    ]);
  });
});

describe("inboxes", () => {
  test("create, list, get, rename and delete speak the API's fields", async (t) => {
    const { server, blueping } = await setup(t, (request) => ({ status: request.method === "POST" ? 201 : 200, body: request.path === "/v1/inboxes" && request.method === "GET" ? { data: [INBOX] } : INBOX }));
    await blueping.inboxes.create({ username: "acme-support", displayName: "Acme Support", clientId: "c1" });
    await blueping.inboxes.list();
    await blueping.inboxes.get(INBOX.id);
    await blueping.inboxes.update(INBOX.id, { displayName: null });
    await blueping.inboxes.delete(INBOX.id);
    assert.deepEqual(server.requests[0].body, { username: "acme-support", display_name: "Acme Support", client_id: "c1" });
    assert.deepEqual(server.requests.map((request) => `${request.method} ${request.path}`), ["POST /v1/inboxes", "GET /v1/inboxes", `GET /v1/inboxes/${INBOX.id}`, `PATCH /v1/inboxes/${INBOX.id}`, `DELETE /v1/inboxes/${INBOX.id}`]);
    assert.deepEqual(server.requests[3].body, { display_name: null });
  });

  test("A2A: create and update carry a2a, update sends only what it changes, and listMessages narrows by channel", async (t) => {
    const ON = { ...INBOX, a2a: true, a2a_url: "https://blueping.dev/a2a/acme-support", a2a_card_url: "https://blueping.dev/a2a/acme-support/.well-known/agent-card.json" };
    const { server, blueping } = await setup(t, (request) => ({ status: request.method === "POST" ? 201 : 200, body: request.method === "GET" ? { data: [], order: "newest_first", next_cursor: null, next_since: null, held: HELD } : ON }));
    await blueping.inboxes.create({ username: "acme-support", a2a: true });
    const on = await blueping.inboxes.update(INBOX.id, { a2a: true });
    await blueping.inboxes.update(INBOX.id, { displayName: "Acme", a2a: false });
    await blueping.inboxes.listMessages(INBOX.id, { channel: "a2a" });
    assert.deepEqual(server.requests[0].body, { username: "acme-support", a2a: true });
    assert.deepEqual(server.requests[1].body, { a2a: true }, "a field left out stays as it is: no display_name goes");
    assert.deepEqual(server.requests[2].body, { display_name: "Acme", a2a: false });
    assert.deepEqual(server.requests[3].query, { channel: "a2a" });
    assert.equal(on.a2a_card_url, ON.a2a_card_url);
  });

  test("listMessages passes since, wait, q, the thread and include=held, and waits longer for its answer", async (t) => {
    const { server, blueping } = await setup(t, async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { status: 200, body: { data: [], order: "oldest_first", next_cursor: null, next_since: "em_1", held: HELD } };
    }, { timeoutMs: 200 });
    const page = await blueping.inboxes.listMessages(INBOX.id, { since: "em_1", wait: 5, q: "invoice", threadId: "th_1", includeHeld: true, limit: 10 });
    assert.equal(page.held.count, 1);
    assert.deepEqual(server.requests[0].query, { since: "em_1", wait: "5", q: "invoice", thread_id: "th_1", include: "held", limit: "10" });
  });

  test("send carries an Idempotency-Key and keeps it for its retry after a 500", async (t) => {
    let calls = 0;
    const { server, blueping } = await setup(t, () => (++calls === 1 ? apiError(500, "internal_error", "Oops") : { status: 202, body: { id: "em_1", inbox_id: INBOX.id, thread_id: "th_1", status: "sent" } }));
    const sent = await blueping.inboxes.send(INBOX.id, { to: ["Ana <ana@example.com>", { address: "bo@example.com", name: "Bo" }], subject: "Hello", text: "Hi", attachments: [{ filename: "a.txt", contentType: "text/plain", content: new TextEncoder().encode("hello") }] });
    assert.equal(sent.status, "sent");
    assert.equal(server.requests.length, 2);
    const [first, second] = server.requests;
    assert.match(first.headers["idempotency-key"], UUID);
    assert.equal(second.headers["idempotency-key"], first.headers["idempotency-key"], "the retry reuses the key: never sent twice");
    assert.deepEqual(first.body.attachments, [{ filename: "a.txt", content_type: "text/plain", content_base64: "aGVsbG8=" }]);
    assert.deepEqual(first.body.to, ["Ana <ana@example.com>", { address: "bo@example.com", name: "Bo" }]);
  });

  test("waitForCode waits 60 seconds by default and throws no_code_yet with what to do", async (t) => {
    const { server, blueping } = await setup(t, () => apiError(404, "no_code_yet", "No message with a code yet.", { next_action: "Call again.", retry_after: 1 }));
    await assert.rejects(blueping.waitForCode(INBOX.id, { from: "github.com" }), (error) => error instanceof BluepingError && error.code === "no_code_yet" && error.retry_after === 1 && error.details.next_action === "Call again.");
    assert.deepEqual(server.requests[0].query, { wait: "60", from: "github.com" });
    assert.equal(server.requests[0].path, `/v1/inboxes/${INBOX.id}/code`);
  });

  test("waitForCode returns the code", async (t) => {
    const { blueping } = await setup(t, () => ({ status: 200, body: { code: "482913", link: null, message_id: "em_1", thread_id: "th_1", from: { address: "noreply@service.example", name: null }, subject: "Your code", received_at: "2026-11-21T10:00:00.000Z", codes: [{ value: "482913" }] } }));
    assert.equal((await blueping.inboxes.waitForCode(INBOX.id, { wait: 0 })).code, "482913");
  });

  test("listThreads pages with a cursor", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 200, body: { data: [], next_cursor: null } }));
    await blueping.inboxes.listThreads(INBOX.id, { limit: 5, cursor: "th_9" });
    assert.deepEqual(server.requests[0].query, { limit: "5", cursor: "th_9" });
  });
});

describe("email messages and threads", () => {
  test("reply to an A2A message carries a2a_state and data, and reads the task it went to", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 202, body: { id: "em_3", inbox_id: INBOX.id, thread_id: "th_1", status: "sent", channel: "a2a", a2a: { task_id: "task_1", context_id: "ctx_1", task_state: "input_required" }, next_action: "Task task_1 waits for the caller's answer." } }));
    const answer = await blueping.messages.reply("em_1", { text: "Which day suits you?", a2aState: "input_required", data: { slots: ["10:00", "14:30"] } });
    assert.deepEqual(server.requests[0].body, { text: "Which day suits you?", a2a_state: "input_required", data: { slots: ["10:00", "14:30"] } });
    assert.match(server.requests[0].headers["idempotency-key"], UUID);
    assert.equal(answer.channel, "a2a");
    assert.equal(answer.a2a.task_state, "input_required");
  });

  test("reply answers with reply_all and a key; get, raw and attachment read with the key", async (t) => {
    const { server, blueping } = await setup(t, (request) => {
      if (request.path.endsWith("/raw")) return { status: 200, body: "From: a@b.example\r\n\r\nHi", headers: { "content-type": "message/rfc822" } };
      if (request.path.includes("/attachments/")) return { status: 200, body: "%PDF", headers: { "content-type": "application/pdf" } };
      if (request.method === "POST") return { status: 202, body: { id: "em_2", inbox_id: INBOX.id, thread_id: "th_1", status: "sent" } };
      return { status: 200, body: { id: "em_1", text: "Hi" } };
    });
    await blueping.messages.reply("em_1", { text: "Thanks", replyAll: true, idempotencyKey: "reply-1" });
    assert.deepEqual(server.requests[0].body, { text: "Thanks", reply_all: true });
    assert.equal(server.requests[0].headers["idempotency-key"], "reply-1");
    assert.equal((await blueping.messages.get("em_1")).text, "Hi");
    assert.equal(new TextDecoder().decode(await blueping.messages.raw("em_1")), "From: a@b.example\r\n\r\nHi");
    const file = await blueping.messages.attachment("em_1", "att_1");
    assert.equal(file.contentType, "application/pdf");
    assert.equal(server.requests.at(-1).path, "/v1/messages/em_1/attachments/att_1");
  });

  test("threads.get asks for the held messages when told to, and me.limits reads the mail limits", async (t) => {
    const { server, blueping } = await setup(t, (request) => ({ status: 200, body: request.path === "/v1/me/limits" ? { plan: "free" } : { id: "th_1", messages: [], held: HELD } }));
    await blueping.threads.get("th_1", { includeHeld: true });
    assert.deepEqual(server.requests[0].query, { include: "held" });
    assert.equal((await blueping.me.limits()).plan, "free");
  });

  test("a send past a limit comes back queued, its Blueping-Usage header read into usage, and ifLimited goes as if_limited", async (t) => {
    const queued = { id: "em_1", inbox_id: INBOX.id, thread_id: "th_1", status: "queued", sends_at: "2026-11-23T00:00:00.000Z", reason: "daily_limit_reached", next_action: "It goes out by itself." };
    const { server, blueping } = await setup(t, () => ({ status: 202, body: queued, headers: { "blueping-usage": "day=100/100; month=1840/3000" } }));
    const sent = await blueping.inboxes.send(INBOX.id, { to: "ana@example.com", subject: "Hi", text: "Hi" });
    assert.equal(sent.status, "queued");
    assert.equal(sent.sends_at, queued.sends_at);
    assert.deepEqual(sent.usage, { day: { used: 100, allowed: 100 }, month: { used: 1840, allowed: 3000 } });
    assert.equal("if_limited" in server.requests[0].body, false, "left out, the server queues");
    await blueping.inboxes.send(INBOX.id, { to: "ana@example.com", subject: "Hi", text: "Hi", ifLimited: "refuse" });
    await blueping.messages.reply("em_1", { text: "Thanks", ifLimited: "refuse" });
    await blueping.messages.forward("em_1", { to: "bo@example.com", ifLimited: "queue" });
    assert.deepEqual(server.requests.slice(1).map((request) => request.body.if_limited), ["refuse", "refuse", "queue"]);
  });

  test("me.mailPlanCheckout posts the plan and the period, Developer by the month when left out", async (t) => {
    const page = { plan: "startup", plan_name: "Startup", period: "year", price: "$790 a year", includes: "500 inboxes", url: "https://checkout.stripe.test/c/pay/cs_1", expires_at: null, next_action: "Give this page to your owner." };
    const { server, blueping } = await setup(t, () => ({ status: 200, body: page }));
    assert.equal((await blueping.me.mailPlanCheckout({ plan: "startup", period: "year" })).url, page.url);
    await blueping.me.mailPlanCheckout();
    assert.deepEqual(server.requests.map((request) => [request.method, request.path, request.body]), [
      ["POST", "/v1/me/mail-plan", { plan: "startup", period: "year" }],
      ["POST", "/v1/me/mail-plan", { plan: "developer", period: "month" }],
    ]);
  });
});

describe("labels, forwards and attachments as text", () => {
  test("messages.label and threads.label send only the lists given", async (t) => {
    const { server, blueping } = await setup(t, (request) => ({ status: 200, body: { id: request.path.split("/").at(-1), labels: ["invoices"] } }));
    assert.deepEqual((await blueping.messages.label("em_1", { add: ["invoices"] })).labels, ["invoices"]);
    await blueping.threads.label("th_1", { add: ["signups"], remove: ["todo"] });
    assert.deepEqual(server.requests.map((request) => [request.method, request.path, request.body]), [
      ["PATCH", "/v1/messages/em_1", { add_labels: ["invoices"] }],
      ["PATCH", "/v1/threads/th_1", { add_labels: ["signups"], remove_labels: ["todo"] }],
    ]);
  });

  test("forward carries its recipients, its note and an Idempotency-Key, and attachments false when asked", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 202, body: { id: "em_3", inbox_id: INBOX.id, thread_id: "th_9", status: "sent" } }));
    const sent = await blueping.messages.forward("em_1", { to: "accounting@acme.example", cc: ["bo@example.com"], text: "For you.", attachments: false, idempotencyKey: "fwd-1" });
    assert.equal(sent.thread_id, "th_9");
    assert.equal(server.requests[0].path, "/v1/messages/em_1/forward");
    assert.deepEqual(server.requests[0].body, { to: "accounting@acme.example", cc: ["bo@example.com"], text: "For you.", attachments: false });
    assert.equal(server.requests[0].headers["idempotency-key"], "fwd-1");
  });

  test("attachmentText reads a file's text, and asks for a held message's file only when told to", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 200, body: { id: "att_1", message_id: "em_1", filename: "a.txt", content_type: "text/plain", size: 5, text: "hello", truncated: false, safety: { verdict: "clear", reasons: [] } } }));
    assert.equal((await blueping.messages.attachmentText("em_1", "att_1")).text, "hello");
    await blueping.messages.attachmentText("em_1", "att_1", { includeHeld: true });
    assert.equal(server.requests[0].path, "/v1/messages/em_1/attachments/att_1/text");
    assert.deepEqual(server.requests[0].query, {});
    assert.deepEqual(server.requests[1].query, { include: "held" });
  });

  test("inboxes.list takes q, listMessages and listThreads take labels, q and include=held", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 200, body: { data: [], next_cursor: null, held: { threads: 0, show_with: "include=held" } } }));
    await blueping.inboxes.list({ q: "support" });
    await blueping.inboxes.listMessages(INBOX.id, { labels: ["invoices", "unpaid"] });
    await blueping.inboxes.listThreads(INBOX.id, { q: "invoice", labels: ["invoices"], includeHeld: true, limit: 5 });
    assert.deepEqual(server.requests.map((request) => request.query), [{ q: "support" }, { labels: "invoices,unpaid" }, { q: "invoice", labels: "invoices", include: "held", limit: "5" }]);
  });

  test("threads.delete deletes, and says what is left of a long thread", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 200, body: { id: "th_1", deleted: false, messages: 1000, remaining: 20, next_action: "Call again." } }));
    const gone = await blueping.threads.delete("th_1");
    assert.equal(gone.remaining, 20);
    assert.equal(`${server.requests[0].method} ${server.requests[0].path}`, "DELETE /v1/threads/th_1");
  });
});

describe("drafts and scheduled sends", () => {
  const DRAFT = { id: "dr_1", inbox_id: INBOX.id, status: "scheduled", to: [], cc: [], bcc: [], subject: "Hi", preview: "Hello", attachments: [], reply_to_message_id: null, send_at: "2026-11-22T09:00:00.000Z", message_id: null, error: null, created_at: "2026-11-21T10:00:00.000Z", updated_at: "2026-11-21T10:00:00.000Z" };

  test("create sends the fields given in the API's names, a Date as ISO 8601", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 201, body: DRAFT }));
    await blueping.drafts.create(INBOX.id, {
      to: "ana@example.com",
      subject: "Hi",
      text: "Hello",
      replyToMessageId: "em_1",
      sendAt: new Date("2026-11-22T09:00:00Z"),
      attachments: [{ filename: "a.txt", contentType: "text/plain", content: new TextEncoder().encode("hello") }],
    });
    assert.equal(server.requests[0].path, `/v1/inboxes/${INBOX.id}/drafts`);
    assert.deepEqual(server.requests[0].body, {
      to: "ana@example.com",
      subject: "Hi",
      text: "Hello",
      attachments: [{ filename: "a.txt", content_type: "text/plain", content_base64: "aGVsbG8=" }],
      reply_to_message_id: "em_1",
      send_at: "2026-11-22T09:00:00.000Z",
    });
  });

  test("create carries an Idempotency-Key and keeps it for its retry after a lost answer: one draft, never two", async (t) => {
    let calls = 0;
    const { server, blueping } = await setup(t, () => (++calls === 1 ? apiError(500, "internal_error", "Oops") : { status: 201, body: DRAFT }));
    const draft = await blueping.drafts.create(INBOX.id, { to: "ana@example.com", subject: "Hi", text: "Hello", sendAt: "2026-11-22T09:00:00Z" });
    assert.equal(draft.id, "dr_1");
    assert.equal(server.requests.length, 2);
    const [first, second] = server.requests;
    assert.match(first.headers["idempotency-key"], UUID);
    assert.equal(second.headers["idempotency-key"], first.headers["idempotency-key"], "the retry reuses the key: the server answers it with the same draft");
    const own = await blueping.drafts.create(INBOX.id, { subject: "Mine", idempotencyKey: "draft-key-1" });
    assert.equal(own.id, "dr_1");
    assert.equal(server.requests[2].headers["idempotency-key"], "draft-key-1");
    assert.equal(server.requests[2].body.idempotencyKey, undefined, "the key travels as a header, never in the body");
  });

  test("a call the server can't recognize again is never retried: setOwner, verifySignup, an inbox without clientId", async (t) => {
    const { server, blueping } = await setup(t, () => apiError(500, "internal_error", "Oops"));
    await assert.rejects(blueping.setOwner("owner@acme.example"), (error) => error instanceof BluepingError && error.code === "internal_error");
    await assert.rejects(blueping.verifySignup("482913"), (error) => error instanceof BluepingError && error.code === "internal_error");
    await assert.rejects(blueping.inboxes.create({ displayName: "Acme" }), (error) => error instanceof BluepingError && error.code === "internal_error");
    assert.equal(server.requests.length, 3, "one request each");
    await assert.rejects(blueping.inboxes.create({ clientId: "c1" }), (error) => error instanceof BluepingError);
    assert.equal(server.requests.length, 6, "with clientId, retried twice: the server returns the same inbox");
  });

  test("update sends only what changes, and sendAt null unschedules", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 200, body: { ...DRAFT, status: "draft", send_at: null } }));
    const draft = await blueping.drafts.update("dr_1", { sendAt: null });
    assert.equal(draft.status, "draft");
    assert.deepEqual(server.requests[0].body, { send_at: null });
    assert.equal(`${server.requests[0].method} ${server.requests[0].path}`, "PATCH /v1/drafts/dr_1");
  });

  test("list, get, send and delete reach their routes", async (t) => {
    const { server, blueping } = await setup(t, (request) => {
      if (request.method === "POST") return { status: 202, body: { ...DRAFT, status: "sent", message_id: "em_5", message: { id: "em_5", inbox_id: INBOX.id, thread_id: "th_5", status: "sent" } } };
      if (request.method === "DELETE") return { status: 200, body: { id: "dr_1", inbox_id: INBOX.id, deleted: true, status: "canceled", next_action: "Nothing more to do." } };
      return { status: 200, body: request.path.endsWith("/drafts") ? { data: [DRAFT], next_cursor: null } : DRAFT };
    });
    await blueping.drafts.list(INBOX.id, { status: "scheduled", limit: 10 });
    await blueping.drafts.get("dr_1");
    assert.equal((await blueping.drafts.send("dr_1")).message.id, "em_5");
    assert.equal((await blueping.drafts.delete("dr_1")).status, "canceled");
    assert.deepEqual(server.requests.map((request) => `${request.method} ${request.path}`), [`GET /v1/inboxes/${INBOX.id}/drafts`, "GET /v1/drafts/dr_1", "POST /v1/drafts/dr_1/send", "DELETE /v1/drafts/dr_1"]);
    assert.deepEqual(server.requests[0].query, { status: "scheduled", limit: "10" });
  });

  test("a refused send throws draft_sent with what to do", async (t) => {
    const { blueping } = await setup(t, () => apiError(409, "draft_sent", "This draft was sent.", { next_action: "Write a new draft.", message_id: "em_5" }));
    await assert.rejects(blueping.drafts.send("dr_1"), (error) => error instanceof BluepingError && error.code === "draft_sent" && error.details.next_action === "Write a new draft.");
  });
});

describe("allow and block rules", () => {
  test("list, add and remove speak the API's fields", async (t) => {
    const RULE = { id: "rule_1", inbox_id: INBOX.id, direction: "receive", action: "block", value: "@spam.example", created_at: "2026-11-21T10:00:00.000Z" };
    const { server, blueping } = await setup(t, (request) => ({ status: request.method === "POST" ? 201 : 200, body: request.method === "GET" ? { data: [RULE] } : request.method === "DELETE" ? { ...RULE, deleted: true } : RULE }));
    assert.equal((await blueping.rules.list(INBOX.id, { direction: "receive" })).data[0].value, "@spam.example");
    await blueping.rules.add(INBOX.id, { direction: "receive", action: "block", value: "@spam.example" });
    assert.equal((await blueping.rules.remove(INBOX.id, "rule_1")).deleted, true);
    assert.deepEqual(server.requests.map((request) => `${request.method} ${request.path}`), [`GET /v1/inboxes/${INBOX.id}/rules`, `POST /v1/inboxes/${INBOX.id}/rules`, `DELETE /v1/inboxes/${INBOX.id}/rules/rule_1`]);
    assert.deepEqual(server.requests[0].query, { direction: "receive" });
    assert.deepEqual(server.requests[1].body, { direction: "receive", action: "block", value: "@spam.example" });
  });
});

describe("API 2.0", () => {
  test("inboxes.list pages with limit and cursor, and iterate follows next_cursor to the last page", async (t) => {
    const SECOND = { ...INBOX, id: "inb_2", address: "acme-2@blueping.dev" };
    const { server, blueping } = await setup(t, (request) => ({ status: 200, body: request.query.cursor ? { data: [SECOND], order: "oldest_first", next_cursor: null } : { data: [INBOX], order: "oldest_first", next_cursor: INBOX.id } }));
    const page = await blueping.inboxes.list({ limit: 1, q: "acme" });
    assert.equal(page.next_cursor, INBOX.id);
    assert.deepEqual(server.requests[0].query, { q: "acme", limit: "1" });
    const all = [];
    for await (const inbox of blueping.inboxes.iterate({ q: "acme", limit: 1 })) all.push(inbox.id);
    assert.deepEqual(all, [INBOX.id, "inb_2"]);
    assert.deepEqual(server.requests.slice(1).map((request) => request.query), [{ q: "acme", limit: "1" }, { q: "acme", limit: "1", cursor: INBOX.id }]);
  });

  test("createMany and deleteMany post the batches, and a batch without a clientId on each item is never retried", async (t) => {
    let calls = 0;
    const { server, blueping } = await setup(t, (request) => {
      calls++;
      if (request.path.endsWith("/batch-delete")) return { status: 200, body: { data: [{ id: INBOX.id, status: 200, address: INBOX.address, deleted_at: "2026-11-27T10:00:00.000Z" }], deleted: 1, failed: 0, next_action: "Their addresses are retired." } };
      return calls === 1 ? apiError(500, "internal_error", "Oops") : { status: 200, body: { data: [{ index: 0, status: 201, inbox: INBOX }], created: 1, existing: 0, failed: 0, next_action: "Done." } };
    });
    await assert.rejects(blueping.inboxes.createMany([{ username: "acme-1" }]), (error) => error.code === "internal_error");
    assert.equal(server.requests.length, 1, "an item without clientId would be made twice: never retried");
    const made = await blueping.inboxes.createMany([{ username: "acme-1", displayName: "Acme", clientId: "cust_1" }]);
    assert.equal(made.created, 1);
    assert.deepEqual(server.requests[1].body, { inboxes: [{ username: "acme-1", display_name: "Acme", client_id: "cust_1" }] });
    const gone = await blueping.inboxes.deleteMany([INBOX.id]);
    assert.equal(gone.deleted, 1);
    assert.deepEqual(server.requests.map((request) => `${request.method} ${request.path}`), ["POST /v1/inboxes/batch", "POST /v1/inboxes/batch", "POST /v1/inboxes/batch-delete"]);
    assert.deepEqual(server.requests[2].body, { ids: [INBOX.id] });
  });

  test("update renames an inbox with username, once, and reads previous_addresses", async (t) => {
    const RENAMED = { ...INBOX, address: "acme-help@blueping.dev", username: "acme-help", previous_addresses: [{ address: INBOX.address, receives_until: "2026-12-27T10:00:00.000Z" }] };
    const { server, blueping } = await setup(t, (request) => (request.body?.username === "acme-taken" ? apiError(500, "internal_error", "Oops") : { status: 200, body: RENAMED }));
    const renamed = await blueping.inboxes.update(INBOX.id, { username: "acme-help" });
    assert.equal(renamed.previous_addresses[0].address, INBOX.address);
    assert.deepEqual(server.requests[0].body, { username: "acme-help" });
    await assert.rejects(blueping.inboxes.update(INBOX.id, { username: "acme-taken" }), (error) => error.code === "internal_error");
    assert.equal(server.requests.length, 2, "a rename is never retried");
  });

  test("messages.release posts once, and keys.list reads each key's inbox and permissions", async (t) => {
    const KEY_INFO = { id: "key_1", name: "Support bot", mode: "live", last4: "k0Q2", created_at: "2026-11-27T09:00:00.000Z", last_used_at: null, inbox_id: INBOX.id, permissions: ["email:read", "email:send"], full: false };
    const { server, blueping } = await setup(t, (request) =>
      request.path === "/v1/keys" ? { status: 200, body: { data: [KEY_INFO] } } : { status: 200, body: { id: "em_9", inbox_id: INBOX.id, thread_id: "th_1", held: false, held_reason: "unauthenticated", released_at: "2026-11-27T09:20:00.000Z", released_by: { type: "api_key", id: "key_1" }, next_action: "It now shows in lists." } },
    );
    const released = await blueping.messages.release("em_9");
    assert.equal(released.held, false);
    assert.equal(`${server.requests[0].method} ${server.requests[0].path}`, "POST /v1/messages/em_9/release");
    const keys = await blueping.keys.list();
    assert.deepEqual([keys.data[0].inbox_id, keys.data[0].permissions, keys.data[0].full], [INBOX.id, ["email:read", "email:send"], false]);
  });

  test("permission_denied and inbox_out_of_scope throw their own classes, with required and keyInboxId", async (t) => {
    const { blueping } = await setup(t, (request) =>
      request.path.endsWith("/release")
        ? apiError(403, "permission_denied", "This key lacks held:release.", { required: "held:release", next_action: "Use a key that holds held:release." })
        : apiError(403, "inbox_out_of_scope", "This key reaches one inbox.", { key_inbox_id: INBOX.id, next_action: "Use that inbox." }),
    );
    await assert.rejects(blueping.messages.release("em_9"), (error) => error instanceof PermissionDenied && error instanceof BluepingError && error.required === "held:release" && error.status === 403);
    await assert.rejects(blueping.inboxes.get("inb_other"), (error) => error instanceof InboxOutOfScope && error.keyInboxId === INBOX.id && error.code === "inbox_out_of_scope");
  });

  test("suppressions list, get, add and remove, with the address in the path", async (t) => {
    const ENTRY = { address: "bob@example.net", reason: "manual", scope: "agent", source: "api", inbox_id: null, message_id: null, detail: null, read_only: false, created_at: "2026-11-27T10:00:00.000Z", expires_at: null };
    const { server, blueping } = await setup(t, (request) => {
      if (request.method === "GET" && request.path === "/v1/suppressions") return { status: 200, body: { data: [ENTRY], next_cursor: null } };
      if (request.method === "GET") return { status: 200, body: { address: ENTRY.address, suppressed: true, entries: [ENTRY] } };
      if (request.method === "DELETE") return { status: 200, body: { address: ENTRY.address, deleted: true } };
      return { status: 201, body: ENTRY };
    });
    assert.equal((await blueping.suppressions.list({ reason: "manual", inboxId: INBOX.id, limit: 10 })).data[0].address, ENTRY.address);
    assert.equal((await blueping.suppressions.get("bob@example.net")).suppressed, true);
    assert.equal((await blueping.suppressions.add("bob@example.net", { note: "asked to stop" })).reason, "manual");
    assert.equal((await blueping.suppressions.remove("bob@example.net")).deleted, true);
    assert.deepEqual(server.requests.map((request) => `${request.method} ${request.path}`), ["GET /v1/suppressions", "GET /v1/suppressions/bob%40example.net", "POST /v1/suppressions", "DELETE /v1/suppressions/bob%40example.net"]);
    assert.deepEqual(server.requests[0].query, { reason: "manual", inbox_id: INBOX.id, limit: "10" });
    assert.deepEqual(server.requests[2].body, { address: "bob@example.net", note: "asked to stop" });
  });

  test("inboxes.deliverability reads days and series", async (t) => {
    const { server, blueping } = await setup(t, () => ({ status: 200, body: { inbox_id: INBOX.id, days: 7, status: "too_few_sends", next_action: "Nothing to do yet.", rates: { delivery: 1, hard_bounce: 0, complaint: 0 } } }));
    assert.equal((await blueping.inboxes.deliverability(INBOX.id, { days: 7, series: true })).status, "too_few_sends");
    assert.equal(server.requests[0].path, `/v1/inboxes/${INBOX.id}/deliverability`);
    assert.deepEqual(server.requests[0].query, { days: "7", series: "day" });
  });

  test("events.list passes the filters, and iterate follows next_after with a wait", async (t) => {
    const EVENT = (id) => ({ id, type: "email.received", inbox_id: INBOX.id, created_at: "2026-11-27T09:00:12.000Z", data: { message_id: "em_1", subject: "Confirm your email" } });
    const { server, blueping } = await setup(t, (request) =>
      request.query.after === "evt_2"
        ? { status: 200, body: { data: [], order: "oldest_first", next_after: "evt_2", has_more: false, gap: false } }
        : { status: 200, body: { data: [EVENT("evt_1"), EVENT("evt_2")], order: "oldest_first", next_after: "evt_2", has_more: false, gap: false } },
    );
    const page = await blueping.events.list({ types: ["email.received", "email.bounced"], inboxId: INBOX.id, limit: 20, wait: 5 });
    assert.equal(page.next_after, "evt_2");
    assert.deepEqual(server.requests[0].query, { types: "email.received,email.bounced", inbox_id: INBOX.id, limit: "20", wait: "5" });
    const controller = new AbortController();
    const seen = [];
    for await (const event of blueping.events.iterate({ after: "evt_0", wait: 1, signal: controller.signal })) {
      seen.push(event.id);
      if (seen.length === 2) controller.abort();
    }
    assert.deepEqual(seen, ["evt_1", "evt_2"]);
    const followed = [];
    for await (const event of blueping.events.iterate({ follow: false })) followed.push(event.id);
    assert.deepEqual(followed, ["evt_1", "evt_2"], "follow false stops once caught up");
  });

  test("usage.get, search and searchIterate send their query", async (t) => {
    const { server, blueping } = await setup(t, (request) =>
      request.path === "/v1/usage"
        ? { status: 200, body: { account_id: "acct_1", month: "2026-11", totals: { sent: 3 }, inboxes: { data: [], next_cursor: null } } }
        : { status: 200, body: { data: [{ id: request.query.cursor ? "em_2" : "em_1" }], order: "newest_first", next_cursor: request.query.cursor ? null : "em_1", held: HELD, index: { pending: 0 } } },
    );
    assert.equal((await blueping.usage.get({ month: "2026-11", inboxId: INBOX.id })).totals.sent, 3);
    assert.deepEqual(server.requests[0].query, { month: "2026-11", inbox_id: INBOX.id });
    const found = await blueping.search({ q: "invoice november", from: "@billing.example", after: new Date("2026-11-01T00:00:00Z"), hasAttachment: true, includeHeld: true, limit: 20 });
    assert.equal(found.index.pending, 0);
    assert.deepEqual(server.requests[1].query, { q: "invoice november", from: "@billing.example", after: "2026-11-01T00:00:00.000Z", has_attachment: "true", include: "held", limit: "20" });
    const ids = [];
    for await (const message of blueping.searchIterate({ q: "invoice" })) ids.push(message.id);
    assert.deepEqual(ids, ["em_1", "em_2"]);
  });

  test("feedback.send and webhooks with an inbox", async (t) => {
    const { server, blueping } = await setup(t, (request) => (request.path === "/v1/feedback" ? { status: 201, body: { id: "fb_1", received_at: "2026-11-26T14:03:10.000Z", next_action: "The team reads every report." } } : { status: 201, body: { id: "we_1", url: "https://example.com/hook", events: ["email.bounced"], enabled: true, livemode: true, created_at: "2026-11-27T10:00:00.000Z", inbox_id: INBOX.id, kind: "webhook" } }));
    assert.equal((await blueping.feedback.send({ kind: "bug", message: "GET /v1/inboxes answered 500.", requestId: "req_1" })).id, "fb_1");
    assert.deepEqual(server.requests[0].body, { kind: "bug", message: "GET /v1/inboxes answered 500.", request_id: "req_1" });
    assert.equal((await blueping.webhooks.create({ url: "https://example.com/hook", events: ["email.bounced"], inboxId: INBOX.id })).inbox_id, INBOX.id);
    assert.deepEqual(server.requests[1].body, { url: "https://example.com/hook", events: ["email.bounced"], inbox_id: INBOX.id });
  });

  test("BluepingOrg reads BLUEPING_ADMIN_KEY and calls the organization routes with it", async (t) => {
    const server = await startMockServer((request) => {
      if (request.path === "/v1/org/agents" && request.method === "POST") return { status: 201, body: { agent: { id: "acct_7", name: "Acme Support", status: "active", plan: "free", client_id: "cust_42", created_at: "2026-11-27T10:00:00.000Z" }, inbox: INBOX, api_key: "bp_live_new", key: { id: "key_9", inbox_id: INBOX.id, permissions: ["email:read", "email:send"], full: false }, next_action: "Save api_key now." } };
      if (request.path === "/v1/org/audit") return { status: 200, body: { data: [{ id: "aud_1", at: "2026-11-27T10:00:00.000Z", action: "key.created", actor: { type: "admin_key", id: "akey_1" }, agent_id: "acct_7", data: {} }], next_cursor: null } };
      if (request.path.endsWith("/keys") && request.method === "POST") return { status: 201, body: { id: "key_10", name: "Backend", mode: "live", key: "bp_live_x", last4: "xxxx", created_at: "2026-11-27T10:00:00.000Z", last_used_at: null, inbox_id: null, permissions: ["email:read"], full: false, next_action: "Save key now." } };
      return { status: 200, body: { id: "org_1", name: "Acme", created_at: "2026-11-27T10:00:00.000Z", agents: 1, admin_keys: 1 } };
    });
    t.after(() => server.close());
    const before = process.env.BLUEPING_ADMIN_KEY;
    process.env.BLUEPING_ADMIN_KEY = "bp_admin_0123456789abcdefghijklmnopqrstuv";
    t.after(() => (before === undefined ? delete process.env.BLUEPING_ADMIN_KEY : (process.env.BLUEPING_ADMIN_KEY = before)));
    const org = new BluepingOrg({ baseUrl: server.url });
    assert.equal((await org.get()).name, "Acme");
    const made = await org.agents.create({ name: "Acme Support", clientId: "cust_42", inbox: { username: "acme-support", displayName: "Acme Support" }, key: { name: "Acme backend", inboxScoped: true, permissions: ["email:read", "email:send"] } });
    assert.equal(made.api_key, "bp_live_new");
    assert.deepEqual(server.requests[1].body, { name: "Acme Support", client_id: "cust_42", inbox: { username: "acme-support", display_name: "Acme Support" }, key: { name: "Acme backend", inbox_scoped: true, permissions: ["email:read", "email:send"] } });
    assert.equal((await org.keys.create("acct_7", { name: "Backend", permissions: ["email:read"] })).key, "bp_live_x");
    const actions = [];
    for await (const entry of org.audit.iterate({ agentId: "acct_7", action: "key.created" })) actions.push(entry.action);
    assert.deepEqual(actions, ["key.created"]);
    assert.deepEqual(server.requests.at(-1).query, { action: "key.created", agent_id: "acct_7" });
    assert.ok(server.requests.every((request) => request.headers.authorization === "Bearer bp_admin_0123456789abcdefghijklmnopqrstuv"));
    delete process.env.BLUEPING_ADMIN_KEY;
    assert.throws(() => new BluepingOrg({ baseUrl: server.url }), (error) => error instanceof BluepingError && error.code === "missing_api_key");
  });
});
