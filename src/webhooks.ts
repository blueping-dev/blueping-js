import { isRecord, webCrypto } from "./runtime.js";
import type { A2AEvent, EmailDeliveryEvent, EmailEvent, EmailSuppressedEvent, WebhookEvent } from "./types.js";

export type WebhookVerificationErrorCode =
  | "missing_secret"
  | "missing_signature"
  | "invalid_signature_header"
  | "signature_mismatch"
  | "timestamp_outside_tolerance"
  | "invalid_payload";

/** Thrown by verifyWebhook. Answer the request with a 400 and do not act on it. */
export class WebhookVerificationError extends Error {
  override readonly name = "WebhookVerificationError";
  readonly code: WebhookVerificationErrorCode;

  constructor(code: WebhookVerificationErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface VerifyWebhookParams {
  /** The request body exactly as received, before any JSON parsing: a string or its bytes. */
  rawBody: string | Uint8Array | ArrayBuffer;
  /** The value of the Blueping-Signature header. */
  signature: string | null | undefined;
  /** Your webhook secret (whsec_...), returned when you set the webhook. */
  secret: string;
  /** Oldest accepted event, in seconds. Default 300. */
  toleranceSeconds?: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Checks the Blueping-Signature header of a webhook request and returns the parsed event.
 * Throws a WebhookVerificationError when the signature is wrong, missing or too old.
 */
export async function verifyWebhook(params: VerifyWebhookParams): Promise<WebhookEvent> {
  const { rawBody, signature, secret, toleranceSeconds = 300 } = params;
  if (!secret) throw new WebhookVerificationError("missing_secret", "Pass your webhook secret (whsec_...).");
  if (!signature) {
    throw new WebhookVerificationError("missing_signature", "The Blueping-Signature header is missing.");
  }
  const { timestamp, candidates } = parseSignatureHeader(signature);
  const body = toBytes(rawBody);

  // The signed message is "<timestamp>.<raw body>", hashed with HMAC-SHA256 and the secret.
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix);
  message.set(body, prefix.length);
  const { subtle } = await webCrypto();
  const key = await subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const expected = toHex(new Uint8Array(await subtle.sign("HMAC", key, message)));
  if (!candidates.some((candidate) => constantTimeEqual(candidate, expected))) {
    throw new WebhookVerificationError("signature_mismatch", "The signature does not match this body and secret.");
  }

  const age = Math.floor(Date.now() / 1000) - timestamp;
  if (Math.abs(age) > toleranceSeconds) {
    throw new WebhookVerificationError(
      "timestamp_outside_tolerance",
      age > 0
        ? `The event was signed ${age} seconds ago, more than the ${toleranceSeconds} allowed.`
        : `The event is signed ${-age} seconds in the future. Check this machine's clock.`,
    );
  }

  let event: unknown;
  try {
    event = JSON.parse(decoder.decode(body));
  } catch {
    throw new WebhookVerificationError("invalid_payload", "The body is not valid JSON.");
  }
  if (!isRecord(event) || typeof event.type !== "string" || typeof event.id !== "string") {
    throw new WebhookVerificationError("invalid_payload", "The body is not a Blueping event.");
  }
  return event as unknown as WebhookEvent;
}

/** Splits "t=<unix seconds>,v1=<hex>[,v1=<hex>]" into the timestamp and the signatures. */
function parseSignatureHeader(header: string): { timestamp: number; candidates: string[] } {
  let timestamp: number | undefined;
  const candidates: string[] = [];
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name === "t" && /^\d+$/.test(value)) timestamp = Number(value);
    if (name === "v1" && value) candidates.push(value.toLowerCase());
  }
  if (timestamp === undefined || candidates.length === 0) {
    throw new WebhookVerificationError(
      "invalid_signature_header",
      "The Blueping-Signature header must look like t=<unix seconds>,v1=<hex>.",
    );
  }
  return { timestamp, candidates };
}

function toBytes(rawBody: unknown): Uint8Array {
  if (typeof rawBody === "string") return encoder.encode(rawBody);
  // Covers Uint8Array, Node's Buffer and other views, even from another realm.
  if (ArrayBuffer.isView(rawBody)) return new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  if (Object.prototype.toString.call(rawBody) === "[object ArrayBuffer]") return new Uint8Array(rawBody as ArrayBuffer);
  throw new TypeError(
    "rawBody must be the raw request body as a string or bytes, before JSON parsing. " +
      'With Express, use express.raw({ type: "application/json" }) on the webhook route.',
  );
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** Compares in time that depends only on the expected length, never on where the strings differ. */
function constantTimeEqual(received: string, expected: string): boolean {
  let diff = received.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) {
    // Past the end of `received`, charCodeAt gives NaN, which `| 0` turns into 0.
    diff |= (received.charCodeAt(i) | 0) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * True for an email event: email.received, email.held, email.sent or email.failed (a queued send refused when its
 * time came), from one of the agent's inboxes. Switching on event.type tells them apart too; this narrows the type in
 * one check.
 */
export function isEmailEvent(event: WebhookEvent): event is EmailEvent {
  return event.type === "email.received" || event.type === "email.held" || event.type === "email.sent" || event.type === "email.failed";
}

/**
 * True for a delivery event: email.delivered, email.deferred, email.bounced or email.complained, one recipient each in
 * data.delivery, and email.suppressed, an address that joined the agent's suppression list (data.suppression).
 */
export function isDeliveryEvent(event: WebhookEvent): event is EmailDeliveryEvent | EmailSuppressedEvent {
  return ["email.delivered", "email.deferred", "email.bounced", "email.complained", "email.suppressed"].includes(event.type);
}

/**
 * True for an A2A event: a2a.received or a2a.held, a message another agent sent one of the agent's inboxes over A2A.
 * Answer it with messages.reply(), which goes to its task.
 */
export function isA2AEvent(event: WebhookEvent): event is A2AEvent {
  return event.type === "a2a.received" || event.type === "a2a.held";
}
