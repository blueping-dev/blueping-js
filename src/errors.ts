import { isRecord } from "./runtime.js";

/**
 * Error codes from the API, plus four this client adds:
 * missing_api_key, network_error (no response arrived), http_error (a response without
 * a Blueping error body, such as a proxy page) and invalid_response (a body that is not JSON).
 */
export type BluepingErrorCode =
  | "daily_limit_reached"
  | "sending_paused"
  | "rate_limited"
  | "unauthorized"
  | "https_required"
  | "payment_review"
  | "account_suspended"
  | "invalid_json"
  | "idempotency_conflict"
  | "not_found"
  | "message_not_found"
  | "key_not_found"
  | "webhook_not_set"
  | "webhook_not_found"
  | "too_many_webhooks"
  | "invalid_events"
  | "session_required"
  | "invalid_name"
  | "reserved_name"
  | "invalid_url"
  | "too_many_keys"
  | "invalid_mode"
  | "live_key_required"
  | "permission_denied"
  | "inbox_out_of_scope"
  | "invalid_permissions"
  | "admin_key_required"
  | "message_not_held"
  | "message_held"
  | "suppression_not_found"
  | "suppression_read_only"
  | "recipient_suppressed"
  | "too_many_admin_keys"
  | "org_agent_limit"
  | "free_plan_taken"
  | "username_taken"
  | "username_invalid"
  | "rename_limited"
  | "internal_error"
  | "missing_api_key"
  | "network_error"
  | "http_error"
  | "invalid_response"
  | (string & {});

export interface BluepingErrorInit {
  status: number;
  code: BluepingErrorCode;
  message: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

/** Thrown for every failed call. Check `code` to decide what to do. */
export class BluepingError extends Error {
  override readonly name: string = "BluepingError";
  /** HTTP status of the response, or 0 when no response arrived. */
  readonly status: number;
  /** Machine-readable reason, such as "daily_limit_reached". */
  readonly code: BluepingErrorCode;
  /** Every field of the API error besides code and message. */
  readonly details: Readonly<Record<string, unknown>>;
  /** When the daily count resets, as an ISO date (daily_limit_reached). */
  declare readonly resets_at?: string;
  /** The plan's daily limit that was reached (daily_limit_reached). */
  declare readonly limit?: number;
  /** Where the agent's owner lifts the limit, on plan and quota refusals: a payment page or a claim page. Their decision. */
  declare readonly upgrade_url?: string;
  /** On a limit an owner can lift: one line, with upgrade_url, for the agent to pass on to its owner as it is. */
  declare readonly owner_message?: string;
  /** What to do now, written for an agent. */
  declare readonly next_action?: string;
  /** Where the docs explain this code: https://blueping.dev/docs/errors#<code>. */
  declare readonly docs_url?: string;
  /** A count the error says is left, when it carries one. */
  declare readonly remaining?: number;
  /** Seconds to wait before trying again, when a wait is known, as on rate_limited. */
  declare readonly retry_after?: number;

  constructor(init: BluepingErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.status = init.status;
    this.code = init.code;
    this.details = init.details ?? {};
    const { resets_at, limit, remaining, upgrade_url, owner_message, next_action, docs_url, retry_after } = this.details;
    if (typeof resets_at === "string") this.resets_at = resets_at;
    if (typeof upgrade_url === "string") this.upgrade_url = upgrade_url;
    if (typeof owner_message === "string") this.owner_message = owner_message;
    if (typeof next_action === "string") this.next_action = next_action;
    if (typeof docs_url === "string") this.docs_url = docs_url;
    if (typeof limit === "number") this.limit = limit;
    if (typeof remaining === "number") this.remaining = remaining;
    if (typeof retry_after === "number") this.retry_after = retry_after;
  }
}

/**
 * The key lacks the permission this call needs (403 permission_denied). `required` names it, such as "held:read":
 * make a key that holds it, or leave the call to a person.
 */
export class PermissionDenied extends BluepingError {
  override readonly name: string = "PermissionDenied";
  /** The permission the call needs, such as "email:send" or "held:read". */
  readonly required: string | null;

  constructor(init: BluepingErrorInit) {
    super(init);
    const required = this.details.required;
    this.required = typeof required === "string" ? required : null;
  }
}

/**
 * The key reaches one inbox, and the call named another inbox or the whole agent (403 inbox_out_of_scope).
 * `keyInboxId` is the inbox the key reaches, when the answer says it.
 */
export class InboxOutOfScope extends BluepingError {
  override readonly name: string = "InboxOutOfScope";
  /** The one inbox this key reaches. */
  readonly keyInboxId: string | null;

  constructor(init: BluepingErrorInit) {
    super(init);
    const inbox = this.details.key_inbox_id ?? this.details.inbox_id;
    this.keyInboxId = typeof inbox === "string" ? inbox : null;
  }
}

/** @internal Builds the error for a non-2xx response from its parsed JSON body, if any. */
export function errorFromResponse(status: number, statusText: string, body: unknown): BluepingError {
  const payload = isRecord(body) && isRecord(body.error) ? body.error : null;
  if (payload && typeof payload.code === "string") {
    const { code, message, ...details } = payload;
    const init = {
      status,
      code,
      message: typeof message === "string" && message ? message : `Blueping answered ${status} (${code}).`,
      details,
    };
    if (code === "permission_denied") return new PermissionDenied(init);
    if (code === "inbox_out_of_scope") return new InboxOutOfScope(init);
    return new BluepingError(init);
  }
  const reason = statusText ? `${status} ${statusText}` : String(status);
  return new BluepingError({ status, code: "http_error", message: `Blueping answered HTTP ${reason}.` });
}
