import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, test } from "node:test";
import { Blueping, isA2AEvent, isEmailEvent, verifyWebhook, WebhookVerificationError } from "../dist/index.js";
import { startMockServer } from "./helpers/mock-server.mjs";

const SECRET = "whsec_0123456789abcdef0123456789abcdef0123456789abcdef";
const EVENT = {
  id: "evt_8Lq2mP4xW0aTn7Ks1BvQ",
  type: "email.received",
  created_at: "2026-11-04T19:42:07.000Z",
  data: {
    channel: "email",
    message: {
      id: "em_9PzR4fYc1KwM6tDq3VxB",
      from: { address: "ana@example.com", name: "Ana" },
      text: "Can I move my 7pm to 8? 🙂",
      created_at: "2026-11-04T19:42:07.000Z",
    },
  },
};
const BODY = JSON.stringify(EVENT);
const now = () => Math.floor(Date.now() / 1000);

/** Signs the way the Blueping server does: HMAC-SHA256 of "<t>.<raw body>", hex. */
function sign(body, { secret = SECRET, timestamp = now() } = {}) {
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

const failsWith = (code) => (error) => {
  assert.ok(error instanceof WebhookVerificationError, `expected a WebhookVerificationError, got ${error}`);
  assert.equal(error.code, code);
  assert.equal(error.name, "WebhookVerificationError");
  return true;
};

describe("verifyWebhook", () => {
  test("accepts a valid signature and returns the parsed event", async () => {
    const event = await verifyWebhook({ rawBody: BODY, signature: sign(BODY), secret: SECRET });
    assert.deepEqual(event, EVENT);
    assert.equal(event.type, "email.received");
    assert.equal(event.data.message.text, "Can I move my 7pm to 8? 🙂");
  });

  test("accepts the body as a Buffer, a Uint8Array or an ArrayBuffer", async () => {
    const signature = sign(BODY);
    const buffer = Buffer.from(BODY);
    const bytes = new TextEncoder().encode(BODY);
    for (const rawBody of [buffer, bytes, bytes.buffer, new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)]) {
      assert.deepEqual(await verifyWebhook({ rawBody, signature, secret: SECRET }), EVENT);
    }
  });

  test("rejects a tampered body", async () => {
    const signature = sign(BODY);
    const tampered = BODY.replace("7pm to 8", "7pm to 9");
    await assert.rejects(verifyWebhook({ rawBody: tampered, signature, secret: SECRET }), failsWith("signature_mismatch"));
  });

  test("rejects a re-serialized body, which is why the raw body is required", async () => {
    const signature = sign(BODY);
    const reserialized = JSON.stringify(JSON.parse(BODY), null, 2);
    await assert.rejects(verifyWebhook({ rawBody: reserialized, signature, secret: SECRET }), failsWith("signature_mismatch"));
  });

  test("rejects a tampered timestamp", async () => {
    const [, v1] = sign(BODY).split(",");
    await assert.rejects(
      verifyWebhook({ rawBody: BODY, signature: `t=${now() - 1},${v1}`, secret: SECRET }),
      failsWith("signature_mismatch"),
    );
  });

  test("rejects the wrong secret", async () => {
    await assert.rejects(
      verifyWebhook({ rawBody: BODY, signature: sign(BODY, { secret: "whsec_other" }), secret: SECRET }),
      failsWith("signature_mismatch"),
    );
  });

  test("rejects an event older than 300 seconds, even when the signature is right", async () => {
    const signature = sign(BODY, { timestamp: now() - 301 });
    await assert.rejects(verifyWebhook({ rawBody: BODY, signature, secret: SECRET }), failsWith("timestamp_outside_tolerance"));
  });

  test("accepts an event just inside the window, and honors toleranceSeconds", async () => {
    assert.ok(await verifyWebhook({ rawBody: BODY, signature: sign(BODY, { timestamp: now() - 290 }), secret: SECRET }));
    const old = sign(BODY, { timestamp: now() - 500 });
    assert.ok(await verifyWebhook({ rawBody: BODY, signature: old, secret: SECRET, toleranceSeconds: 600 }));
    await assert.rejects(
      verifyWebhook({ rawBody: BODY, signature: sign(BODY, { timestamp: now() - 20 }), secret: SECRET, toleranceSeconds: 10 }),
      failsWith("timestamp_outside_tolerance"),
    );
  });

  test("rejects an event signed far in the future", async () => {
    const signature = sign(BODY, { timestamp: now() + 400 });
    await assert.rejects(verifyWebhook({ rawBody: BODY, signature, secret: SECRET }), failsWith("timestamp_outside_tolerance"));
  });

  test("accepts any matching v1 when several are sent, and uppercase hex", async () => {
    const timestamp = now();
    const good = createHmac("sha256", SECRET).update(`${timestamp}.${BODY}`).digest("hex");
    const header = `t=${timestamp}, v1=${"0".repeat(64)}, v1=${good.toUpperCase()}`;
    assert.deepEqual(await verifyWebhook({ rawBody: BODY, signature: header, secret: SECRET }), EVENT);
  });

  test("rejects a missing or malformed header and a missing secret", async () => {
    await assert.rejects(verifyWebhook({ rawBody: BODY, signature: undefined, secret: SECRET }), failsWith("missing_signature"));
    await assert.rejects(verifyWebhook({ rawBody: BODY, signature: "", secret: SECRET }), failsWith("missing_signature"));
    for (const header of ["garbage", "t=abc,v1=00", `t=${now()}`, "v1=00", `t=${now()},v2=00`]) {
      await assert.rejects(verifyWebhook({ rawBody: BODY, signature: header, secret: SECRET }), failsWith("invalid_signature_header"));
    }
    await assert.rejects(verifyWebhook({ rawBody: BODY, signature: sign(BODY), secret: "" }), failsWith("missing_secret"));
  });

  test("rejects a short or truncated signature", async () => {
    const full = sign(BODY);
    await assert.rejects(verifyWebhook({ rawBody: BODY, signature: full.slice(0, -1), secret: SECRET }), failsWith("signature_mismatch"));
    await assert.rejects(verifyWebhook({ rawBody: BODY, signature: `${full}0`, secret: SECRET }), failsWith("signature_mismatch"));
  });

  test("rejects a signed body that is not a Blueping event", async () => {
    for (const body of ["not json", "[1,2]", '{"hello":"world"}']) {
      await assert.rejects(verifyWebhook({ rawBody: body, signature: sign(body), secret: SECRET }), failsWith("invalid_payload"));
    }
  });

  test("explains what to pass when given a parsed body", async () => {
    await assert.rejects(
      verifyWebhook({ rawBody: EVENT, signature: sign(BODY), secret: SECRET }),
      (error) => error instanceof TypeError && /express\.raw/.test(error.message),
    );
  });

  test("works without a global crypto, as on Node 18", async (t) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    if (!descriptor?.configurable) return t.skip("globalThis.crypto cannot be hidden here");
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
    t.after(() => Object.defineProperty(globalThis, "crypto", descriptor));

    assert.equal(globalThis.crypto, undefined);
    assert.deepEqual(await verifyWebhook({ rawBody: BODY, signature: sign(BODY), secret: SECRET }), EVENT);

    // The client also needs crypto for its idempotency keys.
    const server = await startMockServer(() => ({ status: 202, body: { id: "em_1", status: "sent", inbox_id: "inb_1", to: [{ address: "ana@example.com", name: null }], created_at: "" } }));
    t.after(() => server.close());
    await new Blueping({ apiKey: "bp_live_test", baseUrl: server.url }).inboxes.send("inb_1", { to: "ana@example.com", subject: "Hi", text: "Hi" });
    assert.match(server.requests[0].headers["idempotency-key"], /^[0-9a-f-]{36}$/);
  });
});

describe("event guards", () => {
  test("isA2AEvent knows a2a.received and a2a.held, and isEmailEvent never takes them", () => {
    const a2a = { id: "evt_1", type: "a2a.received", created_at: "2026-11-22T10:00:00.000Z", livemode: true, data: { channel: "a2a", inbox: {}, message: {}, task: { id: "task_1", context_id: "ctx_1", state: "submitted" } } };
    assert.equal(isA2AEvent(a2a), true);
    assert.equal(isA2AEvent({ ...a2a, type: "a2a.held" }), true);
    assert.equal(isEmailEvent(a2a), false);
    assert.equal(isA2AEvent({ ...a2a, type: "email.received", data: { channel: "email" } }), false);
  });
});
