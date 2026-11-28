// Compiled with `tsc -p test/tsconfig.json`, never run. It checks the published types the
// way an app sees them: through the package name, from dist/*.d.ts.
import {
  Blueping,
  BluepingError,
  isA2AEvent,
  isDeliveryEvent,
  isEmailEvent,
  verifyWebhook,
  WebhookVerificationError,
  type Account,
  type BluepingErrorCode,
  type WebhookEvent,
} from "blueping";

const blueping = new Blueping({ apiKey: "bp_live_test", baseUrl: "http://localhost:8787", maxRetries: 1, timeoutMs: 5000 });

export async function examples(): Promise<void> {
  const account: Account = await blueping.me.get();
  const paused: boolean = account.status === "paused";
  const webhookUrl: string | undefined = account.webhook?.url;
  const renamed: string = (await blueping.me.update({ name: "Acme Bot" })).name;
  const secret: string | undefined = (await blueping.webhook.set("https://example.com/hook")).secret;
  const removed: void = await blueping.webhook.remove();
  const delivery: string = (await blueping.webhook.test()).delivery_id;
  const added = await blueping.webhooks.create({ url: "https://example.com/hook", events: ["email.received", "email.failed"] });
  const addedSecret: string | undefined = added.secret;
  const hookIds: string[] = (await blueping.webhooks.list()).data.map((hook) => hook.id);
  const turnedOff: boolean = (await blueping.webhooks.update(added.id, { enabled: false })).enabled;
  const gone: void = await blueping.webhooks.delete(added.id);
  const docsUrl: string | undefined = new BluepingError({ status: 404, code: "webhook_not_found", message: "x" }).docs_url;
  const failures = (await blueping.webhook.deliveries()).data.filter((item) => item.status === "failed");
  const keyIds: string[] = (await blueping.keys.list()).data.map((item) => item.id);
  void [paused, webhookUrl, renamed, secret, removed];
  const reviewCode: BluepingErrorCode = "payment_review";
  // Email inboxes.
  const signed = await Blueping.signup({ name: "Acme Support", ownerEmail: "owner@acme.example" }, { baseUrl: "http://localhost:8787" });
  const apiKey: string = signed.api_key;
  const inbox = await signed.client.inboxes.create({ username: "acme-billing", displayName: "Acme Billing", clientId: "c1" });
  const address: string = inbox.address;
  const code: string | null = (await signed.client.waitForCode(inbox.id, { from: "github.com", wait: 30 })).code;
  const mail = await signed.client.inboxes.listMessages(inbox.id, { since: "em_1", wait: 20, includeHeld: true });
  const held: number = mail.held.count;
  const verdict: "pass" | "fail" | "none" | undefined = mail.data[0]?.auth.verdict;
  const sentMail = await signed.client.inboxes.send(inbox.id, { to: "ana@example.com", subject: "Hello", text: "Hi" });
  const reply = await signed.client.messages.reply(sentMail.id, { text: "Thanks", replyAll: true });
  const threadSize = (await signed.client.threads.get(reply.thread_id)).messages.length;
  const limits = await signed.client.me.limits();
  const mailPlan: "free" | "developer" | "startup" | "scale" = limits.plan;
  const queuedNow: number = limits.usage.queued;
  const warned: string[] = limits.warnings.map((warning) => warning.code);
  const queuedAt: string | undefined = sentMail.status === "queued" ? sentMail.sends_at : undefined;
  const usedToday: number | undefined = sentMail.usage?.day.used;
  const waits = await signed.client.inboxes.send(inbox.id, { to: "ana@example.com", subject: "Hello", text: "Hi", ifLimited: "refuse" });
  const checkout = await signed.client.me.mailPlanCheckout({ plan: "startup", period: "year" });
  const checkoutUrl: string = checkout.url;
  // A2A: the inbox as an agent other agents write to, and the answer that goes to their task.
  const agent = await signed.client.inboxes.update(inbox.id, { a2a: true });
  const cardUrl: string | null = agent.a2a_card_url;
  const reachable: boolean = agent.a2a;
  const renamedOnly = await signed.client.inboxes.update(inbox.id, { displayName: null });
  const fromAgents = await signed.client.inboxes.listMessages(inbox.id, { channel: "a2a" });
  const first = fromAgents.data[0];
  const sender: string | null = first ? first.from.address : null;
  const taskId: string | undefined = first?.a2a?.task_id;
  const answer = await signed.client.messages.reply("em_1", { text: "Tuesday at 10?", a2aState: "input_required", data: { slots: ["10:00"] } });
  const answerState: "completed" | "input_required" | undefined = answer.a2a?.task_state;
  // @ts-expect-error a2aState is completed or input_required
  await signed.client.messages.reply("em_1", { text: "Hi", a2aState: "working" });
  void [apiKey, address, code, held, verdict, threadSize, mailPlan, queuedNow, warned, queuedAt, usedToday, waits, checkoutUrl, cardUrl, reachable, renamedOnly, sender, taskId, answerState];
  void [delivery, failures, keyIds, addedSecret, hookIds, turnedOff, gone, docsUrl, reviewCode];

  try {
    await blueping.inboxes.send("inb_1", { to: "ana@example.com", subject: "Hello", text: "Hi" });
  } catch (error) {
    if (error instanceof BluepingError) {
      const code: string = error.code;
      const statusCode: number = error.status;
      const resetsAt: string | undefined = error.resets_at;
      const limit: number | undefined = error.limit;
      const left: number | undefined = error.remaining;
      const upgrade: string | undefined = error.upgrade_url;
      void [code, statusCode, resetsAt, limit, left, upgrade];
    }
  }

  // Every object's livemode, and each key's mode.
  const live: boolean = (await blueping.me.get()).livemode;
  const keyModes: ("live" | "test")[] = (await blueping.keys.list()).data.map((key) => key.mode);
  void [live, keyModes];
}

export async function webhook(rawBody: string, signature: string | undefined): Promise<string> {
  let event: WebhookEvent;
  try {
    event = await verifyWebhook({ rawBody, signature, secret: "whsec_test", toleranceSeconds: 300 });
  } catch (error) {
    if (error instanceof WebhookVerificationError) return error.code;
    throw error;
  }
  if (isEmailEvent(event)) return event.type + event.data.inbox.address + event.data.message.subject + event.data.message.safety.verdict;
  // Delivery: one recipient per event, and the suppression list.
  if (isDeliveryEvent(event)) return event.type === "email.suppressed" ? event.data.suppression.address + event.data.suppression.scope : event.data.delivery.recipient + event.data.delivery.status + (event.data.message.delivery?.status ?? "");
  // A message another agent sent over A2A: its own events, with the task it started.
  if (isA2AEvent(event)) return event.type + event.data.task.id + (event.data.message.from.name ?? "") + String(event.data.message.from.given_by_caller ?? false);
  switch (event.type) {
    case "test.ping":
      return event.id;
    case "email.draft_failed":
      return event.data.draft.id + (event.data.draft.error?.code ?? "") + event.data.inbox.address;
  }
}
