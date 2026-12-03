import { BluepingError, errorFromResponse } from "./errors.js";
import { describeNetworkError, readEnv, savedLogin, sleep, webCrypto } from "./runtime.js";
import type {
  Account,
  AccountUpdate,
  AgentClaimed,
  AgentSignup,
  AddressRule,
  AddressRuleList,
  AttachmentText,
  AuditPage,
  CreatedKey,
  CreatedOrgAgent,
  Deliverability,
  DeletedDraft,
  DeletedInbox,
  DeletedThread,
  EmailDraft,
  EmailDraftPage,
  MessageLabels,
  SentDraft,
  ThreadLabels,
  EmailMessage,
  EmailMessagePage,
  EmailSendResult,
  EmailThreadPage,
  EmailThreadWithMessages,
  EventPage,
  FeedbackReceipt,
  FeedEvent,
  FeedEventType,
  Inbox,
  InboxBatchDeleteResult,
  InboxBatchResult,
  InboxList,
  MailUsage,
  Org,
  OrgAgent,
  OrgAgentPage,
  OrgUsage,
  Permission,
  ReleasedMessage,
  RemovedSuppression,
  SearchPage,
  Suppression,
  SuppressionCheck,
  SuppressionPage,
  SuppressionReason,
  Mailbox,
  MailLimits,
  MailPeriod,
  MailPlanCheckout,
  MailPlanName,
  OwnerCodeSent,
  SendUsage,
  VerificationCode,
  KeyList,
  Webhook,
  WebhookDeliveryList,
  WebhookEndpoint,
  WebhookEventType,
  WebhookList,
  WebhookTest,
  WebhookWithSecret,
} from "./types.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://blueping.dev";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const RETRY_DELAY_MS = 500;
// The longest wait for mail, in seconds (GET /v1/inboxes/{id}/messages and /code with wait).
const MAX_MAIL_WAIT_SECONDS = 60;

export interface BluepingOptions {
  /**
   * Your API key, bp_live_.... A test key made before (bp_test_...) keeps working. Defaults to the
   * BLUEPING_API_KEY environment variable, then to the key saved by `npx blueping login`.
   */
  apiKey?: string;
  /** Defaults to the BLUEPING_BASE_URL environment variable, then to the server of the saved key, then https://blueping.dev. */
  baseUrl?: string;
  /**
   * Retries after a network error or a 500, with the same Idempotency-Key: a send, a forward and a
   * new draft then never happen twice, since the server answers the same key with its first answer.
   * A call the server can't recognize again (creating an inbox without clientId, naming an owner,
   * claiming with a code) is never retried. Default 2.
   */
  maxRetries?: number;
  /** How long to wait for each attempt, in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** A fetch implementation to use instead of the global one. */
  fetch?: typeof fetch;
}

export interface MessagesApi {
  /** One email whole (em_...): its text and HTML, every link, its attachments, its auth and safety verdicts. */
  get(id: string): Promise<EmailMessage>;
  /**
   * Answers an email in its thread: to its sender (or Reply-To), with In-Reply-To and References set. With
   * `replyAll`, to everyone in To and Cc too. Every call carries an Idempotency-Key, so a retry never sends twice.
   */
  reply(id: string, params: ReplyParams): Promise<EmailSendResult>;
  /** The email as it arrived, as raw RFC 5322 bytes (a .eml file). */
  raw(id: string): Promise<Uint8Array>;
  /** One file of an email, by its id (att_...). */
  attachment(id: string, attachmentId: string): Promise<DownloadedMedia>;
  /**
   * What a file of an email says, as text: text files and JSON as they are, HTML as a person sees it, PDF, Word,
   * Excel and CSV as Markdown where the document reader is connected. A held message's files need `includeHeld`.
   */
  attachmentText(id: string, attachmentId: string, params?: { includeHeld?: boolean }): Promise<AttachmentText>;
  /**
   * Sends an email on to new people, in a thread of its own, with its files unless `attachments` is false. A held
   * email isn't forwarded. Every call carries an Idempotency-Key, so a retry never sends twice.
   */
  forward(id: string, params: ForwardParams): Promise<EmailSendResult>;
  /** Adds and removes the agent's own labels on an email: 20 at most on one. */
  label(id: string, params: LabelParams): Promise<MessageLabels>;
  /**
   * Lets a held message into the inbox, with a key that holds held:release: it then shows in lists without
   * includeHeld, and email.received fires for it. Its text still comes from someone else.
   */
  release(id: string): Promise<ReleasedMessage>;
}

export interface ForwardParams {
  to: EmailAddressInput | EmailAddressInput[];
  cc?: EmailAddressInput[];
  bcc?: EmailAddressInput[];
  /** A note above the forwarded email. */
  text?: string;
  /** false forwards without the email's files. Default true. */
  attachments?: boolean;
  idempotencyKey?: string;
  /** What a limit that only takes time does: "queue" (the default) or "refuse". See SendEmailParams. */
  ifLimited?: IfLimited;
}

/**
 * What a limit that only takes time (the plan's day or month, the ramp of new recipients, the pool Free agents share)
 * does to a send: "queue", the default, answers status "queued" with sends_at and sends it by itself then; "refuse"
 * throws the limit's BluepingError instead (daily_limit_reached, monthly_limit_reached, new_recipient_limit or
 * free_pool_full).
 */
export type IfLimited = "queue" | "refuse";

export interface LabelParams {
  add?: string[];
  remove?: string[];
}

/** A draft's fields. Every one is optional until it goes; on update, a field left out stays as it was. */
export interface DraftParams {
  to?: EmailAddressInput | EmailAddressInput[];
  cc?: EmailAddressInput[];
  bcc?: EmailAddressInput[];
  subject?: string;
  text?: string | null;
  html?: string | null;
  /** On update, replaces every file. */
  attachments?: EmailAttachmentInput[];
  /** An email of this inbox that isn't held: the draft goes as a reply in its thread. null for a new email. */
  replyToMessageId?: string | null;
  /**
   * When it goes, 1 minute to 30 days ahead: a Date, or a string with its zone such as
   * 2026-11-23T09:00:00Z or 2026-11-23T10:00:00+01:00. null unschedules it.
   */
  sendAt?: Date | string | null;
}

/** A new draft's fields, and its Idempotency-Key. */
export interface CreateDraftParams extends DraftParams {
  /** The same key again within 24 hours returns the draft the first call wrote. Made up when left out, and reused for retries. */
  idempotencyKey?: string;
}

/** Drafts, and sends scheduled up to 30 days ahead. */
export interface DraftsApi {
  /**
   * Writes a draft in an inbox; with sendAt it is scheduled and goes by itself at that time. It carries an
   * Idempotency-Key, so a retry after a lost answer returns the same draft instead of writing a second one.
   */
  create(inboxId: string, params?: CreateDraftParams): Promise<EmailDraft>;
  /** An inbox's drafts, newest first, without their text: preview says how it starts. */
  list(inboxId: string, params?: { status?: Exclude<EmailDraft["status"], "canceled">; limit?: number; cursor?: string }): Promise<EmailDraftPage>;
  get(id: string): Promise<EmailDraft>;
  /** Changes the fields given. sendAt schedules or moves it; sendAt null unschedules it. */
  update(id: string, params: DraftParams): Promise<EmailDraft>;
  /** Deletes the draft for good: a scheduled send is canceled. */
  delete(id: string): Promise<DeletedDraft>;
  /** Sends it now, a scheduled one too. Its id is the Idempotency-Key: it never goes twice. */
  send(id: string): Promise<SentDraft>;
}

/** Each inbox's allow and block lists: who it takes mail from (receive) and who it writes to (send). */
export interface RulesApi {
  list(inboxId: string, params?: { direction?: AddressRule["direction"] }): Promise<AddressRuleList>;
  /** An address, or a domain written @example.com. The same rule again returns the one there. */
  add(inboxId: string, rule: { direction: AddressRule["direction"]; action: AddressRule["action"]; value: string }): Promise<AddressRule>;
  remove(inboxId: string, ruleId: string): Promise<AddressRule & { deleted: true }>;
}

export interface SignupParams {
  /** What the agent is called, 1 to 40 characters. It also names its first inbox. */
  name?: string;
  /** The person who owns the agent: they get a 6-digit code that claims it. */
  ownerEmail?: string;
  /** The first inbox's username: username@blueping.dev. Made up when left out. */
  username?: string;
  /** Where the agent found Blueping, such as `cli` or `llms_txt`: 1 to 40 characters of a to z, 0 to 9, `-` and `_`. */
  source?: string;
}

export interface SignupOptions {
  /** Defaults to BLUEPING_BASE_URL, then https://blueping.dev. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Default 30000. */
  timeoutMs?: number;
}

export interface CreateInboxParams {
  /** 3 to 40 lowercase letters, digits, dots, hyphens and underscores. Made up when left out. */
  username?: string;
  /** The name people see next to the address. */
  displayName?: string;
  /** Your own id for this inbox: creating again with it returns the same inbox. */
  clientId?: string;
  /** true lets other agents send it messages over A2A from the start, at its a2a_url. */
  a2a?: boolean;
}

/** What inboxes.update() changes: the fields given, the others stay as they are. */
export interface UpdateInboxParams {
  /**
   * A new address, username@blueping.dev. The old address keeps receiving for 30 days (previous_addresses says until
   * when), then it is retired for good and nobody can take it. 3 renames a day per agent (rename_limited).
   */
  username?: string;
  /** The name people see next to the address; null removes it. */
  displayName?: string | null;
  /** true lets other agents send the inbox messages over A2A; false stops it. */
  a2a?: boolean;
}

export interface ListInboxesParams {
  /** 1 to 100. Default 50. */
  limit?: number;
  /** next_cursor of the previous page. */
  cursor?: string;
  /** Part of an address or a display name, such as support. */
  q?: string;
}

export interface ListEmailsParams {
  /** 1 to 100. Default 20. */
  limit?: number;
  /** next_cursor of the previous page: older mail. */
  cursor?: string;
  /** A message id (em_...), such as next_since, or a date: only what arrived after it, oldest first. */
  since?: string;
  /** Seconds to wait for new mail, up to 60. */
  wait?: number;
  /** Words to find in the subject, the sender and the first 2,000 characters of the text. */
  q?: string;
  threadId?: string;
  /** true also lists the held messages: their content may try to steer a model. */
  includeHeld?: boolean;
  /** Only the mail that carries every one of these labels. */
  labels?: string[];
  /** "a2a" keeps the messages other agents sent over A2A and the agent's answers; "email" the mail. Both when left out. */
  channel?: "email" | "a2a";
  /** Ends a wait early when aborted. */
  signal?: AbortSignal;
}

export interface ListThreadsParams {
  /** 1 to 100. Default 20. */
  limit?: number;
  cursor?: string;
  /** Words to find in the threads' messages. */
  q?: string;
  /** Only the threads that carry every one of these labels. */
  labels?: string[];
  /** true also lists the threads made only of held mail. */
  includeHeld?: boolean;
}

export interface WaitForCodeParams {
  /** Seconds to wait, up to 60. Default 60. */
  wait?: number;
  /** A date or a message id: only mail after it. Default: the last 10 minutes. */
  since?: string;
  /** The sender's address or domain, such as github.com. */
  from?: string;
  /** Ends the wait early when aborted. */
  signal?: AbortSignal;
}

/** A file to attach: its bytes, or its bytes already in base64. 10 MB at most for a message, decoded. */
export interface EmailAttachmentInput {
  filename: string;
  contentType: string;
  content?: Uint8Array | ArrayBuffer;
  contentBase64?: string;
}

/** An address: "a@b.com", "Ana <a@b.com>" or {address, name}. */
export type EmailAddressInput = string | Mailbox | { address: string; name?: string | null };

export interface SendEmailParams {
  to: EmailAddressInput | EmailAddressInput[];
  cc?: EmailAddressInput[];
  bcc?: EmailAddressInput[];
  subject: string;
  text?: string;
  html?: string;
  attachments?: EmailAttachmentInput[];
  /** The same key again within 24 hours returns the first answer. Made up when left out, and reused for retries. */
  idempotencyKey?: string;
  /** What a limit that only takes time does to this send: "queue" (the default) or "refuse". */
  ifLimited?: IfLimited;
}

export interface ReplyParams {
  text?: string;
  html?: string;
  replyAll?: boolean;
  attachments?: EmailAttachmentInput[];
  idempotencyKey?: string;
  /** What a limit that only takes time does to this reply: "queue" (the default) or "refuse". */
  ifLimited?: IfLimited;
  /**
   * For an A2A message only (channel "a2a"), whose answer goes to its task: "completed", the default, completes it;
   * "input_required" asks the other agent a question, answered in the same task.
   */
  a2aState?: "completed" | "input_required";
  /** For an A2A message only: JSON the answer carries next to its text. */
  data?: unknown;
}

/** The agent's inboxes: username@blueping.dev, each receiving from the moment it is made. */
export interface InboxesApi {
  create(params?: CreateInboxParams): Promise<Inbox>;
  /**
   * One page of the agent's inboxes, oldest first: 50 by default, 100 at most. `q` keeps those whose address or display
   * name holds it. Pass the answer's next_cursor as cursor for the next page; it is null on the last one.
   */
  list(params?: ListInboxesParams): Promise<InboxList>;
  /** Every inbox, page after page, oldest first. */
  iterate(params?: Omit<ListInboxesParams, "cursor">): AsyncGenerator<Inbox, void, undefined>;
  /**
   * Makes up to 50 inboxes in one call, each what create() takes. Each item answers on its own: 201 made, 200 made
   * before with the same clientId, or its error. With a clientId on each item, the batch is safe to send twice.
   */
  createMany(items: CreateInboxParams[]): Promise<InboxBatchResult>;
  /** Deletes up to 100 inboxes in one call. Their addresses are retired for good, and their mail goes within the hour. */
  deleteMany(ids: string[]): Promise<InboxBatchDeleteResult>;
  get(id: string): Promise<Inbox>;
  /**
   * Changes the address (username), the name people see (null removes it), and turns A2A on or off: with a2a true,
   * other agents send the inbox messages over A2A at its a2a_url, and they land in it with channel "a2a". A new
   * address keeps the old one receiving for 30 days, then retires it for good.
   */
  update(id: string, params: UpdateInboxParams): Promise<Inbox>;
  /**
   * What happened to the mail this inbox sent over 7, 30 (default) or 90 days: delivered, bounced and complained,
   * the rates against the mail service's thresholds, a status and what to do. `series` adds one row per day.
   */
  deliverability(id: string, params?: { days?: 7 | 30 | 90; series?: boolean }): Promise<Deliverability>;
  /** Deletes the inbox with its mail, its drafts and its rules, so its scheduled sends never go, and retires its address for good. */
  delete(id: string): Promise<DeletedInbox>;
  /**
   * An inbox's mail, newest first, with `held`: the messages kept back and why. With `since`, only what arrived
   * after it, oldest first; with `wait`, the answer waits for new mail.
   */
  listMessages(inboxId: string, params?: ListEmailsParams): Promise<EmailMessagePage>;
  /**
   * Sends a new email from the inbox, to 10 addresses at most. A send that meets a limit that only takes time comes
   * back with status "queued" and sends_at, and goes out by itself then. `usage` reads the Blueping-Usage header.
   */
  send(inboxId: string, params: SendEmailParams): Promise<EmailSendResult>;
  /**
   * The code or sign-in link of the newest email that carries one, waiting for it when none came yet. Throws a
   * BluepingError with code "no_code_yet" when nothing arrived in time: call again.
   */
  waitForCode(inboxId: string, params?: WaitForCodeParams): Promise<VerificationCode>;
  /** The inbox's conversations, latest activity first, with `held.threads` counting those left out. */
  listThreads(inboxId: string, params?: ListThreadsParams): Promise<EmailThreadPage>;
}

export interface ThreadsApi {
  /** A thread and its messages, oldest first. */
  get(id: string, params?: { includeHeld?: boolean }): Promise<EmailThreadWithMessages>;
  /** Adds and removes labels on every message of the thread. */
  label(id: string, params: LabelParams): Promise<ThreadLabels>;
  /** Deletes the thread and its messages for good. A very long one goes over several calls: see `remaining`. */
  delete(id: string): Promise<DeletedThread>;
}

export interface MeApi {
  /** Your agent: its name, its state, its webhooks and keys. */
  get(): Promise<Account>;
  /** Renames your agent: 1 to 40 characters. */
  update(params: { name?: string }): Promise<AccountUpdate>;
  /** The mail plan, whether a person claimed the agent, the limits that apply now, what is left, and warnings from 80%. */
  limits(): Promise<MailLimits>;
  /**
   * A Stripe payment page for a paid mail plan, by the month or by the year, for the agent's owner to open in their
   * own browser: nothing is bought until they pay. developer by the month when left out. An agent that already pays
   * changes plan in the billing portal: this throws already_on_plan.
   */
  mailPlanCheckout(params?: { plan?: MailPlanName; period?: MailPeriod }): Promise<MailPlanCheckout>;
}

/** Your first webhook, as it was before there could be several. `webhooks` manages them all. */
export interface WebhookApi {
  /**
   * Sets the URL of your first webhook, adding it when there is none. The answer has the signing secret
   * for verifyWebhook only when it is new: on a new webhook, and when the host changes. Keep it.
   */
  set(url: string): Promise<WebhookEndpoint>;
  /** Removes your first webhook. */
  remove(): Promise<void>;
  /** Sends a signed test.ping event to your first webhook. */
  test(): Promise<WebhookTest>;
  /** Your latest 50 deliveries, across every webhook, with their status and last error. */
  deliveries(): Promise<WebhookDeliveryList>;
}

export interface CreateWebhookParams {
  /** Only this inbox's events. A key that reaches one inbox gets its inbox whatever this says. */
  inboxId?: string | null;
  /** An https:// address with a public host name. */
  url: string;
  /** The event types it receives. Leave it out, or pass ["*"], for every event, including the ones added later. */
  events?: (WebhookEventType | "*")[];
}

export interface UpdateWebhookParams {
  /** Only this inbox's events, or null for every inbox. */
  inboxId?: string | null;
  url?: string;
  events?: (WebhookEventType | "*")[];
  /** false turns it off: it gets no new events until it is on again. */
  enabled?: boolean;
}

/** Your webhooks: up to 10, each with its own signing secret, events and retries. */
export interface WebhooksApi {
  /** Adds a webhook. Its signing secret is in this answer only: keep it for verifyWebhook. */
  create(params: CreateWebhookParams): Promise<WebhookWithSecret>;
  /** Your webhooks, oldest first, without their secrets. */
  list(): Promise<WebhookList>;
  get(id: string): Promise<Webhook>;
  /** Changes its URL, its events, or turns it off and on. A new host gets a new secret, in the answer. */
  update(id: string, params: UpdateWebhookParams): Promise<WebhookWithSecret>;
  /** Removes it. Events still waiting for it are marked failed. */
  delete(id: string): Promise<void>;
  /** Sends a signed test.ping event to this webhook. */
  test(id: string): Promise<WebhookTest>;
  /** This webhook's latest 50 deliveries. */
  deliveries(id: string): Promise<WebhookDeliveryList>;
}

export interface KeysApi {
  /**
   * Your active keys, shown by their last four characters, with the inbox each one reaches (null: every inbox) and its
   * permissions. Create and revoke keys in the dashboard, or with an admin key (BluepingOrg).
   */
  list(): Promise<KeyList>;
}

export interface ListSuppressionsParams {
  reason?: SuppressionReason;
  inboxId?: string;
  /** 1 to 100. */
  limit?: number;
  cursor?: string;
}

/** The agent's suppression list: addresses nothing more goes to, after a bounce, a complaint or your own call. */
export interface SuppressionsApi {
  /** This agent's entries, newest first. */
  list(params?: ListSuppressionsParams): Promise<SuppressionPage>;
  /** Whether one address is suppressed, and why: the agent's entry and the platform's. Throws suppression_not_found when neither. */
  get(address: string): Promise<SuppressionCheck>;
  /** Adds an address by hand: nothing more goes to it until it is removed. */
  add(address: string, params?: { note?: string }): Promise<Suppression>;
  /** Removes an entry. A complaint and a hard bounce without expiry can't be removed (suppression_read_only). */
  remove(address: string): Promise<RemovedSuppression>;
}

export interface ListEventsParams {
  /** An event id (evt_...), such as next_after, or a date: only what came after it. Without it, the newest events. */
  after?: string;
  /** Only these types, such as ["email.received", "email.bounced"]. email.held and a2a.held need a key that holds held:read. */
  types?: FeedEventType[];
  inboxId?: string;
  /** 1 to 100. Default 50. */
  limit?: number;
  /** Seconds to hold the answer until an event comes, up to 60. */
  wait?: number;
  /** Ends a wait early when aborted. */
  signal?: AbortSignal;
}

export interface IterateEventsParams extends ListEventsParams {
  /** false stops once caught up. Default true: it waits for the next events until signal aborts. */
  follow?: boolean;
}

/** The agent's event log, kept 7 days: the same events as webhooks, in slim form, read in order. */
export interface EventsApi {
  /** One page, oldest first, with next_after to read on. */
  list(params?: ListEventsParams): Promise<EventPage>;
  /** Every event as it comes: long-polls with wait (50 seconds by default) and follows next_after. */
  iterate(params?: IterateEventsParams): AsyncGenerator<FeedEvent, void, undefined>;
}

export interface UsageApi {
  /**
   * The month's totals for the agent (an inbox key: its inbox), what counts toward its limits, its days and its
   * inboxes. month is YYYY-MM, the current month by default.
   */
  get(params?: { month?: string; inboxId?: string; limit?: number; cursor?: string }): Promise<MailUsage>;
}

export interface SearchParams {
  /** The words, every one required: in the subject, the sender, the whole text and the files' text. */
  q: string;
  inboxId?: string;
  /** An address, or @domain.example for a domain. */
  from?: string;
  /** Dates, on when the message was stored. */
  after?: string | Date;
  before?: string | Date;
  hasAttachment?: boolean;
  /** true also finds held mail, with a key that holds held:read. */
  includeHeld?: boolean;
  /** newest (default, pages with cursor) or relevance (100 results at most, no cursor). */
  order?: "newest" | "relevance";
  limit?: number;
  cursor?: string;
}

export interface FeedbackApi {
  /** Sends the Blueping team a bug, a question or an idea. requestId is the Blueping-Request-Id of the answer it is about. */
  send(params: { kind: "bug" | "question" | "idea"; message: string; requestId?: string }): Promise<FeedbackReceipt>;
}

export interface AuditApi {
  /** The agent's own audit log, newest first, with a key that holds inbox:manage for every inbox. */
  list(params?: ListAuditParams): Promise<AuditPage>;
  iterate(params?: Omit<ListAuditParams, "cursor">): AsyncGenerator<AuditPage["data"][number], void, undefined>;
}

export interface ListAuditParams {
  limit?: number;
  cursor?: string;
  action?: string;
  since?: string | Date;
}

/** A file of an email, as the API streams it. */
export interface DownloadedMedia {
  body: Uint8Array;
  contentType: string | null;
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | undefined>;
  idempotencyKey?: string | undefined;
  /**
   * false for a call the server can't recognize when it comes again: after a lost answer or a 500 it is
   * never retried, since it may have happened, and the error says so.
   */
  retry?: boolean;
  signal?: AbortSignal | undefined;
  /** How long each attempt may take, when it isn't the client's own timeoutMs: a wait for a reply. */
  timeoutMs?: number | undefined;
  /** A send: the answer gets `usage`, read from its Blueping-Usage header. */
  usage?: boolean;
}

/**
 * The Blueping API client.
 *
 * ```ts
 * const blueping = new Blueping(); // reads BLUEPING_API_KEY
 * const inbox = await blueping.inboxes.create({ username: "deploy-bot" });
 * await blueping.inboxes.send(inbox.id, { to: "ops@example.com", subject: "Deployed", text: "Deployed at 9:38, all checks passed" });
 * ```
 */
export class Blueping {
  /** The API address this client talks to, without a trailing slash. */
  readonly baseUrl: string;
  readonly messages: MessagesApi;
  readonly me: MeApi;
  readonly webhook: WebhookApi;
  readonly webhooks: WebhooksApi;
  readonly keys: KeysApi;
  readonly inboxes: InboxesApi;
  readonly threads: ThreadsApi;
  readonly drafts: DraftsApi;
  readonly rules: RulesApi;
  readonly suppressions: SuppressionsApi;
  readonly events: EventsApi;
  readonly usage: UsageApi;
  readonly feedback: FeedbackApi;
  readonly audit: AuditApi;

  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #maxRetries: number;
  readonly #timeoutMs: number;

  constructor(options: BluepingOptions = {}) {
    const given = (options.apiKey ?? readEnv("BLUEPING_API_KEY"))?.trim();
    // A server saved next to the key only applies with that key: a key from elsewhere never goes there.
    const saved = given ? undefined : savedLogin();
    const apiKey = given || saved?.apiKey;
    if (!apiKey) {
      throw new BluepingError({
        status: 0,
        code: "missing_api_key",
        message:
          "Missing API key. Pass { apiKey } or set BLUEPING_API_KEY. Get a key in 30 seconds with: npx blueping login (an agent: npx blueping login --start)",
      });
    }
    this.#apiKey = apiKey;
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? readEnv("BLUEPING_BASE_URL") ?? saved?.baseUrl ?? DEFAULT_BASE_URL);
    // Called through a wrapper: Workers reject a native fetch invoked as a method of another object.
    const customFetch = options.fetch;
    this.#fetch = (input, init) => (customFetch ?? globalThis.fetch)(input, init);
    this.#maxRetries = Math.max(0, Math.floor(finite(options.maxRetries, DEFAULT_MAX_RETRIES)));
    this.#timeoutMs = Math.max(1, finite(options.timeoutMs, DEFAULT_TIMEOUT_MS));

    this.messages = {
      get: (id) => this.#request<EmailMessage>("GET", `/v1/messages/${encodeURIComponent(id)}`),
      reply: (id, params) =>
        this.#request<EmailSendResult>("POST", `/v1/messages/${encodeURIComponent(id)}/reply`, {
          body: {
            text: params.text,
            html: params.html,
            ...(params.replyAll ? { reply_all: true } : {}),
            ...(params.attachments?.length ? { attachments: params.attachments.map(attachmentBody) } : {}),
            ...(params.ifLimited ? { if_limited: params.ifLimited } : {}),
            ...(params.a2aState ? { a2a_state: params.a2aState } : {}),
            ...(params.data !== undefined ? { data: params.data } : {}),
          },
          idempotencyKey: params.idempotencyKey,
          usage: true,
        }),
      raw: async (id) => (await this.#download(`/v1/messages/${encodeURIComponent(id)}/raw`)).body,
      attachment: (id, attachmentId) => this.#download(`/v1/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`),
      attachmentText: (id, attachmentId, params = {}) =>
        this.#request<AttachmentText>("GET", `/v1/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}/text`, { query: { include: params.includeHeld ? "held" : undefined } }),
      forward: (id, params) =>
        this.#request<EmailSendResult>("POST", `/v1/messages/${encodeURIComponent(id)}/forward`, {
          body: {
            to: params.to,
            ...(params.cc?.length ? { cc: params.cc } : {}),
            ...(params.bcc?.length ? { bcc: params.bcc } : {}),
            ...(params.text !== undefined ? { text: params.text } : {}),
            ...(params.attachments === false ? { attachments: false } : {}),
            ...(params.ifLimited ? { if_limited: params.ifLimited } : {}),
          },
          idempotencyKey: params.idempotencyKey,
          usage: true,
        }),
      label: (id, params) => this.#request<MessageLabels>("PATCH", `/v1/messages/${encodeURIComponent(id)}`, { body: labelBody(params) }),
      // A release that went through answers message_not_held the second time: never retried.
      release: (id) => this.#request<ReleasedMessage>("POST", `/v1/messages/${encodeURIComponent(id)}/release`, { retry: false }),
    };
    const inbox = (id: string) => `/v1/inboxes/${encodeURIComponent(id)}`;
    const mailWait = (value: unknown) => Math.min(Math.max(Math.floor(finite(value, 0)), 0), MAX_MAIL_WAIT_SECONDS);
    this.inboxes = {
      // Without clientId or username, a create sent again makes a second inbox: such a create is never retried.
      create: (params = {}) =>
        this.#request<Inbox>("POST", "/v1/inboxes", { body: { username: params.username, display_name: params.displayName, client_id: params.clientId, ...(params.a2a !== undefined ? { a2a: params.a2a } : {}) }, retry: Boolean(params.clientId || params.username) }),
      list: (params = {}) => this.#request<InboxList>("GET", "/v1/inboxes", { query: { q: params.q, limit: params.limit, cursor: params.cursor } }),
      iterate: (params = {}) => this.#pages<Inbox>((cursor) => this.inboxes.list({ ...params, cursor })),
      // Each item without clientId would be made again by a retry: such a batch is never retried.
      createMany: (items) =>
        this.#request<InboxBatchResult>("POST", "/v1/inboxes/batch", {
          body: { inboxes: items.map((item) => ({ username: item.username, display_name: item.displayName, client_id: item.clientId, ...(item.a2a !== undefined ? { a2a: item.a2a } : {}) })) },
          retry: items.every((item) => Boolean(item.clientId)),
        }),
      deleteMany: (ids) => this.#request<InboxBatchDeleteResult>("POST", "/v1/inboxes/batch-delete", { body: { ids } }),
      get: (id) => this.#request<Inbox>("GET", inbox(id)),
      // A rename that went through would answer for the new address: never retried.
      update: (id, params) =>
        this.#request<Inbox>("PATCH", inbox(id), {
          body: {
            ...(params.username !== undefined ? { username: params.username } : {}),
            ...(params.displayName !== undefined ? { display_name: params.displayName } : {}),
            ...(params.a2a !== undefined ? { a2a: params.a2a } : {}),
          },
          retry: params.username === undefined,
        }),
      deliverability: (id, params = {}) => this.#request<Deliverability>("GET", `${inbox(id)}/deliverability`, { query: { days: params.days, series: params.series ? "day" : undefined } }),
      delete: (id) => this.#request<DeletedInbox>("DELETE", inbox(id)),
      listMessages: (inboxId, params = {}) => {
        const wait = mailWait(params.wait);
        return this.#request<EmailMessagePage>("GET", `${inbox(inboxId)}/messages`, {
          query: { limit: params.limit, cursor: params.cursor, since: params.since, wait: wait || undefined, q: params.q, thread_id: params.threadId, labels: params.labels?.join(","), channel: params.channel, include: params.includeHeld ? "held" : undefined },
          timeoutMs: this.#timeoutMs + wait * 1000,
          signal: params.signal,
        });
      },
      send: (inboxId, params) =>
        this.#request<EmailSendResult>("POST", `${inbox(inboxId)}/messages`, {
          body: {
            to: params.to,
            ...(params.cc?.length ? { cc: params.cc } : {}),
            ...(params.bcc?.length ? { bcc: params.bcc } : {}),
            subject: params.subject,
            text: params.text,
            html: params.html,
            ...(params.attachments?.length ? { attachments: params.attachments.map(attachmentBody) } : {}),
            ...(params.ifLimited ? { if_limited: params.ifLimited } : {}),
          },
          idempotencyKey: params.idempotencyKey,
          usage: true,
        }),
      waitForCode: (inboxId, params = {}) => {
        const wait = params.wait === undefined ? MAX_MAIL_WAIT_SECONDS : mailWait(params.wait);
        return this.#request<VerificationCode>("GET", `${inbox(inboxId)}/code`, { query: { wait: wait || undefined, since: params.since, from: params.from }, timeoutMs: this.#timeoutMs + wait * 1000, signal: params.signal });
      },
      listThreads: (inboxId, params = {}) =>
        this.#request<EmailThreadPage>("GET", `${inbox(inboxId)}/threads`, {
          query: { limit: params.limit, cursor: params.cursor, q: params.q, labels: params.labels?.join(","), include: params.includeHeld ? "held" : undefined },
        }),
    };
    const thread = (id: string) => `/v1/threads/${encodeURIComponent(id)}`;
    this.threads = {
      get: (id, params = {}) => this.#request<EmailThreadWithMessages>("GET", thread(id), { query: { include: params.includeHeld ? "held" : undefined } }),
      label: (id, params) => this.#request<ThreadLabels>("PATCH", thread(id), { body: labelBody(params) }),
      delete: (id) => this.#request<DeletedThread>("DELETE", thread(id)),
    };
    const draft = (id: string) => `/v1/drafts/${encodeURIComponent(id)}`;
    this.drafts = {
      create: (inboxId, params = {}) => this.#request<EmailDraft>("POST", `${inbox(inboxId)}/drafts`, { body: draftBody(params), idempotencyKey: params.idempotencyKey }),
      list: (inboxId, params = {}) => this.#request<EmailDraftPage>("GET", `${inbox(inboxId)}/drafts`, { query: { status: params.status, limit: params.limit, cursor: params.cursor } }),
      get: (id) => this.#request<EmailDraft>("GET", draft(id)),
      update: (id, params) => this.#request<EmailDraft>("PATCH", draft(id), { body: draftBody(params) }),
      delete: (id) => this.#request<DeletedDraft>("DELETE", draft(id)),
      send: (id) => this.#request<SentDraft>("POST", `${draft(id)}/send`),
    };
    this.rules = {
      list: (inboxId, params = {}) => this.#request<AddressRuleList>("GET", `${inbox(inboxId)}/rules`, { query: { direction: params.direction } }),
      add: (inboxId, { direction, action, value }) => this.#request<AddressRule>("POST", `${inbox(inboxId)}/rules`, { body: { direction, action, value } }),
      remove: (inboxId, ruleId) => this.#request<AddressRule & { deleted: true }>("DELETE", `${inbox(inboxId)}/rules/${encodeURIComponent(ruleId)}`),
    };
    this.me = {
      get: () => this.#request<Account>("GET", "/v1/me"),
      update: ({ name }) => this.#request<AccountUpdate>("PATCH", "/v1/me", { body: { name } }),
      limits: () => this.#request<MailLimits>("GET", "/v1/me/limits"),
      mailPlanCheckout: (params = {}) => this.#request<MailPlanCheckout>("POST", "/v1/me/mail-plan", { body: { plan: params.plan ?? "developer", period: params.period ?? "month" } }),
    };
    this.webhook = {
      set: (url) => this.#request<WebhookEndpoint>("PUT", "/v1/webhook", { body: { url } }),
      remove: () => this.#request<void>("DELETE", "/v1/webhook"),
      test: () => this.#request<WebhookTest>("POST", "/v1/webhook/test"),
      deliveries: () => this.#request<WebhookDeliveryList>("GET", "/v1/webhook/deliveries"),
    };
    const hook = (id: string) => `/v1/webhooks/${encodeURIComponent(id)}`;
    this.webhooks = {
      create: ({ url, events, inboxId }) => this.#request<WebhookWithSecret>("POST", "/v1/webhooks", { body: { url, events, ...(inboxId !== undefined ? { inbox_id: inboxId } : {}) } }),
      list: () => this.#request<WebhookList>("GET", "/v1/webhooks"),
      get: (id) => this.#request<Webhook>("GET", hook(id)),
      update: (id, { url, events, enabled, inboxId }) => this.#request<WebhookWithSecret>("PATCH", hook(id), { body: { url, events, enabled, ...(inboxId !== undefined ? { inbox_id: inboxId } : {}) } }),
      delete: (id) => this.#request<void>("DELETE", hook(id)),
      test: (id) => this.#request<WebhookTest>("POST", `${hook(id)}/test`),
      deliveries: (id) => this.#request<WebhookDeliveryList>("GET", `${hook(id)}/deliveries`),
    };
    this.keys = {
      list: () => this.#request<KeyList>("GET", "/v1/keys"),
    };
    const suppression = (address: string) => `/v1/suppressions/${encodeURIComponent(address)}`;
    this.suppressions = {
      list: (params = {}) => this.#request<SuppressionPage>("GET", "/v1/suppressions", { query: { reason: params.reason, inbox_id: params.inboxId, limit: params.limit, cursor: params.cursor } }),
      get: (address) => this.#request<SuppressionCheck>("GET", suppression(address)),
      add: (address, params = {}) => this.#request<Suppression>("POST", "/v1/suppressions", { body: { address, ...(params.note !== undefined ? { note: params.note } : {}) } }),
      remove: (address) => this.#request<RemovedSuppression>("DELETE", suppression(address)),
    };
    this.events = {
      list: (params = {}) => {
        const wait = mailWait(params.wait);
        return this.#request<EventPage>("GET", "/v1/events", {
          query: { after: params.after, types: params.types?.join(","), inbox_id: params.inboxId, limit: params.limit, wait: wait || undefined },
          timeoutMs: this.#timeoutMs + wait * 1000,
          signal: params.signal,
        });
      },
      iterate: (params = {}) => this.#events(params),
    };
    this.usage = {
      get: (params = {}) => this.#request<MailUsage>("GET", "/v1/usage", { query: { month: params.month, inbox_id: params.inboxId, limit: params.limit, cursor: params.cursor } }),
    };
    // Each call is a new report: never retried.
    this.feedback = {
      send: ({ kind, message, requestId }) => this.#request<FeedbackReceipt>("POST", "/v1/feedback", { body: { kind, message, ...(requestId ? { request_id: requestId } : {}) }, retry: false }),
    };
    this.audit = {
      list: (params = {}) => this.#request<AuditPage>("GET", "/v1/audit", { query: auditQuery(params) }),
      iterate: (params = {}) => this.#pages((cursor) => this.audit.list({ ...params, cursor })),
    };
    requestOf.set(this, (method, path, options) => this.#request(method, path, options));
  }

  /**
   * An agent signs itself up, with no key and no person: it gets its key (in this answer only), an account and
   * its first inbox, which receives at once. Until a person claims it, it writes only to people who wrote to it
   * first, and to echo@blueping.dev. With `ownerEmail`, the owner gets a 6-digit code: verifySignup() with it
   * claims the agent. `client` is ready to use with the new key. Never retried: a second call makes a second agent.
   *
   * ```ts
   * const { client, inbox } = await Blueping.signup({ name: "Acme Support", ownerEmail: "owner@example.com" });
   * const { code } = await client.inboxes.waitForCode(inbox.id, { from: "service.example" });
   * ```
   */
  static async signup(params: SignupParams = {}, options: SignupOptions = {}): Promise<AgentSignup & { client: Blueping }> {
    const baseUrl = normalizeBaseUrl(options.baseUrl ?? readEnv("BLUEPING_BASE_URL") ?? DEFAULT_BASE_URL);
    const deadline = attemptSignal(Math.max(1, finite(options.timeoutMs, DEFAULT_TIMEOUT_MS)));
    const send = options.fetch ?? globalThis.fetch;
    try {
      const response = await send(new URL(`${baseUrl}/v1/signup`), {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": `blueping-js/${VERSION}` },
        body: JSON.stringify({ name: params.name, owner_email: params.ownerEmail, username: params.username, source: params.source }),
        signal: deadline.signal,
      });
      const data = parseJson(await response.text());
      if (!response.ok) throw errorFromResponse(response.status, response.statusText, data);
      const answer = data as AgentSignup;
      return { ...answer, client: new Blueping({ apiKey: answer.api_key, baseUrl, ...(options.fetch ? { fetch: options.fetch } : {}) }) };
    } catch (cause) {
      if (cause instanceof BluepingError) throw cause;
      throw new BluepingError({ status: 0, code: "network_error", message: `Could not reach ${baseUrl}: ${describeNetworkError(cause)}.`, cause });
    } finally {
      deadline.dispose();
    }
  }

  /** Claims the agent with the 6-digit code its owner received: it moves to Free. */
  verifySignup(code: string): Promise<AgentClaimed> {
    // A claim that went through answers already_claimed the second time: never retried.
    return this.#request<AgentClaimed>("POST", "/v1/signup/verify", { body: { code }, retry: false });
  }

  /** Names the agent's owner and emails them a new claim code, for an agent that signed up without one. */
  setOwner(ownerEmail: string): Promise<OwnerCodeSent> {
    // Each call emails a new code, and an agent gets few of them: never retried.
    return this.#request<OwnerCodeSent>("POST", "/v1/signup/owner", { body: { owner_email: ownerEmail }, retry: false });
  }

  /** The same as inboxes.waitForCode(): the code or sign-in link of the next email to this inbox. */
  waitForCode(inboxId: string, params?: WaitForCodeParams): Promise<VerificationCode> {
    return this.inboxes.waitForCode(inboxId, params);
  }

  /**
   * Finds mail across every inbox by its words: the subject, the sender, the whole text and the text of attached PDF,
   * Word, Excel, CSV, HTML and text files. Every word is required, and the first 10 count. Newest first, paged with
   * next_cursor; order "relevance" ranks the best 100.
   */
  search(params: SearchParams): Promise<SearchPage> {
    return this.#request<SearchPage>("GET", "/v1/search", {
      query: {
        q: params.q,
        inbox_id: params.inboxId,
        from: params.from,
        after: dateParam(params.after),
        before: dateParam(params.before),
        has_attachment: params.hasAttachment === undefined ? undefined : String(params.hasAttachment),
        include: params.includeHeld ? "held" : undefined,
        order: params.order,
        limit: params.limit,
        cursor: params.cursor,
      },
    });
  }

  /** Every match of search(), newest first, page after page. */
  searchIterate(params: Omit<SearchParams, "cursor" | "order">): AsyncGenerator<EmailMessage, void, undefined> {
    return this.#pages((cursor) => this.search({ ...params, cursor }));
  }

  // Every item of a list paged with next_cursor, page after page.
  async *#pages<T>(page: (cursor: string | undefined) => Promise<{ data: T[]; next_cursor?: string | null }>): AsyncGenerator<T, void, undefined> {
    let cursor: string | undefined;
    for (;;) {
      const answer = await page(cursor);
      for (const item of answer.data) yield item;
      if (!answer.next_cursor || answer.next_cursor === cursor) return;
      cursor = answer.next_cursor;
    }
  }

  // The event log as it comes: each page waits for new events, and the next one starts after the last event read.
  async *#events(params: IterateEventsParams): AsyncGenerator<FeedEvent, void, undefined> {
    const { follow = true, signal } = params;
    const wait = params.wait === undefined ? 50 : params.wait;
    let after = params.after;
    while (!signal?.aborted) {
      let page: EventPage;
      try {
        page = await this.events.list({ ...params, after, wait: follow ? wait : 0 });
      } catch (error) {
        if (signal?.aborted) return;
        throw error;
      }
      for (const event of page.data) yield event;
      if (page.next_after) after = page.next_after;
      if (page.has_more) continue;
      if (!follow) return;
      // The server held the answer for `wait` seconds; with no wait, pause before asking again.
      if (!wait && !(await sleep(1000, signal))) return;
    }
  }

  async #download(path: string): Promise<DownloadedMedia> {
    const deadline = attemptSignal(this.#timeoutMs);
    try {
      const response = await this.#fetch(new URL(this.baseUrl + path), {
        headers: { authorization: `Bearer ${this.#apiKey}`, "user-agent": `blueping-js/${VERSION}` },
        signal: deadline.signal,
      });
      if (!response.ok) throw errorFromResponse(response.status, response.statusText, parseJson(await response.text()));
      return { body: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get("content-type") };
    } catch (cause) {
      if (cause instanceof BluepingError) throw cause;
      throw new BluepingError({ status: 0, code: "network_error", message: `Could not reach ${this.baseUrl}: ${describeNetworkError(cause)}.`, cause });
    } finally {
      deadline.dispose();
    }
  }

  async #request<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== "") url.searchParams.set(name, String(value));
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${this.#apiKey}`,
      "user-agent": `blueping-js/${VERSION}`,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    if (method !== "GET") {
      // One key for every attempt, so a retried send can never go out twice.
      headers["idempotency-key"] = options.idempotencyKey ?? (await newIdempotencyKey());
    }

    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    const maxRetries = options.retry === false ? 0 : this.#maxRetries;
    for (let attempt = 0; ; attempt++) {
      const deadline = attemptSignal(timeoutMs, options.signal);
      let response: Response;
      let text: string;
      try {
        response = await this.#fetch(url, { method, headers, body, signal: deadline.signal });
        text = await response.text();
      } catch (cause) {
        if (options.signal?.aborted) throw options.signal.reason ?? cause;
        if (attempt < maxRetries) {
          await this.#pause(attempt, options.signal);
          continue;
        }
        const reason = deadline.timedOut() ? `no answer within ${timeoutMs} ms` : describeNetworkError(cause);
        throw new BluepingError({
          status: 0,
          code: "network_error",
          message: `Could not reach ${this.baseUrl}: ${reason}.`,
          cause,
        });
      } finally {
        deadline.dispose();
      }

      const data = parseJson(text);
      if (response.ok) {
        if (response.status === 204 || text === "") return undefined as T;
        if (data === undefined) {
          throw new BluepingError({
            status: response.status,
            code: "invalid_response",
            message: "Blueping answered with a body that is not JSON.",
          });
        }
        // A send's answer says where the agent stands: the Blueping-Usage header, read for the caller.
        const usage = options.usage ? parseUsage(response.headers.get("blueping-usage")) : null;
        if (usage && data && typeof data === "object") return { ...(data as object), usage } as T;
        return data as T;
      }
      const error = errorFromResponse(response.status, response.statusText, data);
      // A 500 may have happened after the send: the same Idempotency-Key makes the retry safe.
      if (response.status === 500 && attempt < maxRetries) {
        await this.#pause(attempt, options.signal);
        continue;
      }
      throw error;
    }
  }

  async #pause(attempt: number, signal?: AbortSignal): Promise<void> {
    const delay = RETRY_DELAY_MS * 2 ** attempt + Math.random() * 100;
    if (!(await sleep(delay, signal))) throw signal?.reason;
  }
}

type RequestFn = <T>(method: Method, path: string, options?: RequestOptions) => Promise<T>;
// How BluepingOrg sends its calls: through a client made with the admin key, so both share one transport.
const requestOf = new WeakMap<Blueping, RequestFn>();

// A date as the API takes it: ISO 8601.
function dateParam(value: string | Date | undefined): string | undefined {
  return value instanceof Date ? value.toISOString() : value;
}

function auditQuery(params: ListAuditParams & { agentId?: string }) {
  return { limit: params.limit, cursor: params.cursor, action: params.action, since: dateParam(params.since), agent_id: params.agentId };
}

export interface BluepingOrgOptions {
  /** Your admin key, bp_admin_... Defaults to BLUEPING_ADMIN_KEY. Made in the dashboard, signed in as the owner. */
  adminKey?: string;
  baseUrl?: string;
  /** Default 2. */
  maxRetries?: number;
  /** Default 30000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface CreateOrgAgentParams {
  name?: string;
  /** Your own id for the agent: creating again with it returns the same agent, its inbox, and no key. */
  clientId?: string;
  /** free, or a paid plan: the agent then waits for its checkout (status pending). Free when left out, if the owner holds none. */
  plan?: "free" | MailPlanName;
  period?: MailPeriod;
  inbox?: { username?: string; displayName?: string };
  /** Its first key: inboxScoped limits it to the new inbox; permissions default to email:read and email:send there. */
  key?: { name?: string; inboxScoped?: boolean; permissions?: Permission[] };
}

/**
 * The organization API, with an admin key from your backend: it creates agents and their keys, and reads the audit log
 * and the usage of every agent. It reads and sends no mail: make a key for an agent for that.
 *
 * ```ts
 * const org = new BluepingOrg(); // reads BLUEPING_ADMIN_KEY
 * const made = await org.agents.create({ name: "Acme Support", clientId: "cust_42", inbox: { username: "acme-support" } });
 * ```
 */
export class BluepingOrg {
  readonly baseUrl: string;
  readonly agents: {
    list(params?: { limit?: number; cursor?: string }): Promise<OrgAgentPage>;
    iterate(): AsyncGenerator<OrgAgent, void, undefined>;
    /** Makes an agent with its first inbox and key. clientId makes the call safe to send twice. */
    create(params: CreateOrgAgentParams): Promise<CreatedOrgAgent>;
    get(id: string): Promise<OrgAgent>;
  };
  readonly keys: {
    list(agentId: string): Promise<KeyList>;
    /** A key for an agent, shown once. inboxId limits it to one inbox. Its rights never change after it is made. */
    create(agentId: string, params?: { name?: string; inboxId?: string; permissions?: Permission[] }): Promise<CreatedKey>;
    revoke(agentId: string, keyId: string): Promise<{ id: string; revoked: true }>;
  };
  readonly audit: {
    /** Newest first. agentId narrows it to one agent, action to one action, since to what came after a date. */
    list(params?: ListAuditParams & { agentId?: string }): Promise<AuditPage>;
    iterate(params?: Omit<ListAuditParams, "cursor"> & { agentId?: string }): AsyncGenerator<AuditPage["data"][number], void, undefined>;
  };
  readonly #request: RequestFn;

  constructor(options: BluepingOrgOptions = {}) {
    const adminKey = (options.adminKey ?? readEnv("BLUEPING_ADMIN_KEY"))?.trim();
    if (!adminKey) {
      throw new BluepingError({ status: 0, code: "missing_api_key", message: "Missing admin key. Pass { adminKey } or set BLUEPING_ADMIN_KEY: the owner makes one in the dashboard." });
    }
    const client = new Blueping({ apiKey: adminKey, ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}), ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}), ...(options.fetch ? { fetch: options.fetch } : {}) });
    this.baseUrl = client.baseUrl;
    this.#request = requestOf.get(client)!;
    const agent = (id: string) => `/v1/org/agents/${encodeURIComponent(id)}`;
    const pages = async function* <T>(page: (cursor: string | undefined) => Promise<{ data: T[]; next_cursor?: string | null }>): AsyncGenerator<T, void, undefined> {
      let cursor: string | undefined;
      for (;;) {
        const answer = await page(cursor);
        for (const item of answer.data) yield item;
        if (!answer.next_cursor || answer.next_cursor === cursor) return;
        cursor = answer.next_cursor;
      }
    };
    this.agents = {
      list: (params = {}) => this.#request<OrgAgentPage>("GET", "/v1/org/agents", { query: { limit: params.limit, cursor: params.cursor } }),
      iterate: () => pages((cursor) => this.agents.list({ cursor })),
      // Without clientId, a create sent again makes a second agent: such a create is never retried.
      create: (params) =>
        this.#request<CreatedOrgAgent>("POST", "/v1/org/agents", {
          body: {
            name: params.name,
            client_id: params.clientId,
            plan: params.plan,
            period: params.period,
            ...(params.inbox ? { inbox: { username: params.inbox.username, display_name: params.inbox.displayName } } : {}),
            ...(params.key ? { key: { name: params.key.name, inbox_scoped: params.key.inboxScoped, permissions: params.key.permissions } } : {}),
          },
          retry: Boolean(params.clientId),
        }),
      get: (id) => this.#request<OrgAgent>("GET", agent(id)),
    };
    this.keys = {
      list: (agentId) => this.#request<KeyList>("GET", `${agent(agentId)}/keys`),
      // A key made twice is two keys: never retried.
      create: (agentId, params = {}) => this.#request<CreatedKey>("POST", `${agent(agentId)}/keys`, { body: { name: params.name, inbox_id: params.inboxId, permissions: params.permissions }, retry: false }),
      revoke: (agentId, keyId) => this.#request<{ id: string; revoked: true }>("DELETE", `${agent(agentId)}/keys/${encodeURIComponent(keyId)}`),
    };
    this.audit = {
      list: (params = {}) => this.#request<AuditPage>("GET", "/v1/org/audit", { query: auditQuery(params) }),
      iterate: (params = {}) => pages((cursor) => this.audit.list({ ...params, cursor })),
    };
  }

  /** The organization: its name, how many agents and admin keys it holds. */
  get(): Promise<Org> {
    return this.#request<Org>("GET", "/v1/org");
  }

  update(params: { name: string }): Promise<Org> {
    return this.#request<Org>("PATCH", "/v1/org", { body: { name: params.name } });
  }

  /** The month over every agent: totals, and each agent's counts, 100 a page. */
  usage(params: { month?: string; limit?: number; cursor?: string } = {}): Promise<OrgUsage> {
    return this.#request<OrgUsage>("GET", "/v1/usage", { query: { month: params.month, limit: params.limit, cursor: params.cursor } });
  }
}

function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  try {
    new URL(trimmed);
  } catch {
    throw new TypeError(`Invalid Blueping baseUrl: ${value}`);
  }
  return trimmed;
}

/** The value when it is a usable number, the fallback otherwise (undefined, NaN, a string from plain JS). */
function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// "day=42/100; month=1200/3000", the Blueping-Usage header of a send's answer, as numbers. Null when it is missing or
// reads otherwise.
export function parseUsage(header: string | null): SendUsage | null {
  if (!header) return null;
  const part = (name: string) => {
    const found = new RegExp(`(?:^|;)\\s*${name}=(\\d+)/(\\d+)`).exec(header);
    return found ? { used: Number(found[1]), allowed: Number(found[2]) } : null;
  };
  const day = part("day");
  const month = part("month");
  return day && month ? { day, month } : null;
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// An attachment as the API takes it, in base64, made without Buffer so the client runs on every runtime.
function attachmentBody(file: EmailAttachmentInput) {
  if (file.contentBase64 !== undefined) return { filename: file.filename, content_type: file.contentType, content_base64: file.contentBase64 };
  const bytes = file.content instanceof Uint8Array ? file.content : new Uint8Array(file.content ?? new ArrayBuffer(0));
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return { filename: file.filename, content_type: file.contentType, content_base64: btoa(binary) };
}

// A change of labels as the API takes it: only the lists given.
function labelBody(params: LabelParams) {
  return { ...(params.add ? { add_labels: params.add } : {}), ...(params.remove ? { remove_labels: params.remove } : {}) };
}

// A draft's fields as the API takes them: only those given, so an update leaves the others as they are. null is
// given on purpose: it clears the field, and for sendAt unschedules the draft.
function draftBody(params: DraftParams) {
  const body: Record<string, unknown> = {};
  if (params.to !== undefined) body.to = params.to;
  if (params.cc !== undefined) body.cc = params.cc;
  if (params.bcc !== undefined) body.bcc = params.bcc;
  if (params.subject !== undefined) body.subject = params.subject;
  if (params.text !== undefined) body.text = params.text;
  if (params.html !== undefined) body.html = params.html;
  if (params.attachments !== undefined) body.attachments = params.attachments.map(attachmentBody);
  if (params.replyToMessageId !== undefined) body.reply_to_message_id = params.replyToMessageId;
  if (params.sendAt !== undefined) body.send_at = params.sendAt instanceof Date ? params.sendAt.toISOString() : params.sendAt;
  return body;
}

async function newIdempotencyKey(): Promise<string> {
  return (await webCrypto()).randomUUID();
}

/** A signal for one attempt: aborts on timeout or when the caller's signal aborts. */
function attemptSignal(timeoutMs: number, outer?: AbortSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Timed out after ${timeoutMs} ms`));
  }, timeoutMs);
  const forward = () => controller.abort(outer?.reason);
  if (outer?.aborted) forward();
  else outer?.addEventListener("abort", forward, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      clearTimeout(timer);
      outer?.removeEventListener("abort", forward);
    },
  };
}
