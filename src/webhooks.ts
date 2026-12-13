/**
 * Webhook helpers.
 *
 * Receiver side (no client needed): {@link verifyWebhookSignature}
 * implements the documented signing scheme — HMAC-SHA256 over
 * `"<timestamp>.<body>"`, header `X-Tymeline-Signature:
 * t=<unix>,v1=<hex>` — with a constant-time comparison and a replay
 * tolerance (5 minutes by default). During a secret-rotation grace
 * window the server appends a second `v1` value signed with the
 * previous secret; verification accepts a match on any `v1`.
 * {@link parseWebhookEvent} turns a verified body into a typed
 * {@link WebhookEvent}. Always verify against the *raw* request body
 * before any JSON re-serialisation.
 *
 * Management side: standalone functions taking the client's request
 * function, wired into `TymelineClient` as methods. Subscription
 * creation is restricted server-side to human principals (spec
 * section 11); the secret is returned exactly once, in the
 * create/rotate response — store it in your secret manager
 * immediately.
 *
 * Delivery is at-least-once: deduplicate on `event_id` (stable
 * across retries); `X-Tymeline-Delivery` identifies the delivery.
 * Payloads carry ids and minimal fields, never record bodies.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export type WebhookQueryValue = string | number | boolean | undefined | null;

export interface WebhookRequestOptions {
  body?: unknown;
  query?: Record<string, WebhookQueryValue>;
}

/** Matches `TymelineClient`'s private `request(method, path, options)`. */
export type WebhookRequestFn = (
  method: string,
  path: string,
  options?: WebhookRequestOptions,
) => Promise<unknown>;

// -- receiver side -----------------------------------------------------------

export const WEBHOOK_REPLAY_TOLERANCE_SECONDS = 300;

/** Canonical event types (plus additive refinements). */
export const WEBHOOK_EVENT_TYPES = [
  "record.created",
  "promotion.proposed",
  "promotion.approved",
  "promotion.rejected",
  "verification.failed",
  "session.ended",
  "record.superseded",
  "handover.created",
  "session.orphaned",
  "graph.edge_promoted",
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/** A parsed webhook delivery payload (ids + minimal fields). */
export interface WebhookEvent {
  event_id: string;
  type: string;
  timestamp: string;
  project_id: string | null;
  data: Record<string, unknown>;
  [key: string]: unknown;
}

function toBuffer(body: string | Uint8Array): Buffer {
  return typeof body === "string"
    ? Buffer.from(body, "utf8")
    : Buffer.from(body);
}

/**
 * Verify a Tymeline webhook delivery signature.
 *
 * `body` is the raw request body; `signatureHeader` is the
 * `X-Tymeline-Signature` value. Returns true when any `v1` signature
 * matches under `secret` (constant-time comparison) and the header
 * timestamp is within `toleranceSeconds` of `nowSeconds` (defaults
 * to the current time). Malformed headers return false.
 */
export function verifyWebhookSignature(
  secret: string,
  body: string | Uint8Array,
  signatureHeader: string,
  toleranceSeconds: number = WEBHOOK_REPLAY_TOLERANCE_SECONDS,
  nowSeconds?: number,
): boolean {
  if (!secret || !signatureHeader) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const rawPart of signatureHeader.split(",")) {
    const part = rawPart.trim();
    if (part.startsWith("t=")) {
      const parsed = Number(part.slice(2));
      if (!Number.isInteger(parsed)) return false;
      timestamp = parsed;
    } else if (part.startsWith("v1=")) {
      signatures.push(part.slice(3));
    }
  }
  if (timestamp === null || signatures.length === 0) return false;
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > toleranceSeconds) return false;
  const signed = Buffer.concat([
    Buffer.from(`${timestamp}.`, "utf8"),
    toBuffer(body),
  ]);
  const expected = createHmac("sha256", secret).update(signed).digest();
  return signatures.some((sig) => {
    let candidate: Buffer;
    try {
      candidate = Buffer.from(sig, "hex");
    } catch {
      return false;
    }
    return candidate.length === expected.length &&
      timingSafeEqual(candidate, expected);
  });
}

/**
 * Parse a (verified) webhook body into a {@link WebhookEvent}.
 * Throws on malformed payloads. Verify the signature first —
 * parsing is not authentication.
 */
export function parseWebhookEvent(
  body: string | Uint8Array | Record<string, unknown>,
): WebhookEvent {
  const payload = typeof body === "string" || body instanceof Uint8Array
    ? JSON.parse(toBuffer(body).toString("utf8"))
    : body;
  if (typeof payload !== "object" || payload === null) {
    throw new Error("webhook event payload must be a JSON object");
  }
  for (const key of ["event_id", "type", "timestamp"] as const) {
    if (!(key in payload)) {
      throw new Error(`webhook event payload missing '${key}'`);
    }
  }
  return payload as WebhookEvent;
}

// -- management side -----------------------------------------------------------

/** A webhook subscription. `secret` is present only on create/rotate. */
export interface WebhookSubscription {
  id: string;
  url: string;
  events: string[];
  project_id: string | null;
  active: boolean;
  allow_private: boolean;
  description: string | null;
  secret_hint: string | null;
  secret_grace_until: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  /** Shown exactly once (create/rotate responses only). */
  secret?: string;
  [key: string]: unknown;
}

export interface WebhookAttempt {
  attempt_number: number;
  started_at: string;
  latency_ms: number | null;
  status_code: number | null;
  outcome: "delivered" | "retry" | "dead";
  error: string | null;
  [key: string]: unknown;
}

/** One delivery-log entry with its attempt history. */
export interface WebhookDelivery {
  delivery_id: string;
  event_id: string;
  subscription_id: string;
  seq: number;
  status: "pending" | "sending" | "delivered" | "dead";
  attempt_count: number;
  next_attempt_at: string | null;
  last_status_code: number | null;
  last_error: string | null;
  redelivery_of: string | null;
  created_at: string;
  updated_at: string;
  attempts: WebhookAttempt[];
  [key: string]: unknown;
}

export interface WebhookDeliveriesPage {
  deliveries: WebhookDelivery[];
  next_cursor: string | null;
  [key: string]: unknown;
}

export interface WebhookEventTypesResponse {
  events: { type: string; description: string }[];
  aliases: Record<string, string[]>;
  [key: string]: unknown;
}

export interface CreateWebhookOptions {
  projectId?: string;
  description?: string;
  /** Local-development only; refused on hosted vaults. */
  allowPrivate?: boolean;
}

export interface ListWebhooksOptions {
  projectId?: string;
  active?: boolean;
}

export interface UpdateWebhookOptions {
  url?: string;
  events?: string[];
  active?: boolean;
  description?: string;
  allowPrivate?: boolean;
}

export interface ListDeliveriesOptions {
  status?: "pending" | "sending" | "delivered" | "dead";
  limit?: number;
  cursor?: string;
}

/** The server's event catalogue (types + accepted aliases). */
export async function webhookEventTypes(
  request: WebhookRequestFn,
): Promise<WebhookEventTypesResponse> {
  return (await request(
    "GET",
    "/v1/webhooks/event-types",
  )) as WebhookEventTypesResponse;
}

/**
 * Create a subscription. The returned `secret` is shown this once —
 * store it immediately. Human principals only (server-enforced).
 */
export async function createWebhook(
  request: WebhookRequestFn,
  url: string,
  events: string[],
  options: CreateWebhookOptions = {},
): Promise<WebhookSubscription> {
  const body: Record<string, unknown> = {
    url,
    events,
    allow_private: options.allowPrivate ?? false,
  };
  if (options.projectId !== undefined) body.project_id = options.projectId;
  if (options.description !== undefined) {
    body.description = options.description;
  }
  return (await request("POST", "/v1/webhooks", {
    body,
  })) as WebhookSubscription;
}

/** List subscriptions visible to the caller. */
export async function listWebhooks(
  request: WebhookRequestFn,
  options: ListWebhooksOptions = {},
): Promise<WebhookSubscription[]> {
  const result = (await request("GET", "/v1/webhooks", {
    query: {
      project_id: options.projectId,
      active: options.active === undefined
        ? undefined
        : options.active
          ? "true"
          : "false",
    },
  })) as { webhooks?: WebhookSubscription[] };
  return result.webhooks ?? [];
}

/** Fetch one subscription (never includes the secret). */
export async function getWebhook(
  request: WebhookRequestFn,
  subscriptionId: string,
): Promise<WebhookSubscription> {
  return (await request(
    "GET",
    `/v1/webhooks/${encodeURIComponent(subscriptionId)}`,
  )) as WebhookSubscription;
}

/** Update a subscription's URL, events, active flag or description. */
export async function updateWebhook(
  request: WebhookRequestFn,
  subscriptionId: string,
  options: UpdateWebhookOptions,
): Promise<WebhookSubscription> {
  const body: Record<string, unknown> = {};
  if (options.url !== undefined) body.url = options.url;
  if (options.events !== undefined) body.events = options.events;
  if (options.active !== undefined) body.active = options.active;
  if (options.description !== undefined) body.description = options.description;
  if (options.allowPrivate !== undefined) {
    body.allow_private = options.allowPrivate;
  }
  return (await request(
    "PATCH",
    `/v1/webhooks/${encodeURIComponent(subscriptionId)}`,
    { body },
  )) as WebhookSubscription;
}

/** Delete a subscription (creator or human admin). */
export async function deleteWebhook(
  request: WebhookRequestFn,
  subscriptionId: string,
): Promise<{ id: string; deleted: boolean }> {
  return (await request(
    "DELETE",
    `/v1/webhooks/${encodeURIComponent(subscriptionId)}`,
  )) as { id: string; deleted: boolean };
}

/**
 * Rotate the signing secret (key-overlap pattern): the new secret is
 * shown once; the old secret keeps verifying until the grace window
 * ends.
 */
export async function rotateWebhookSecret(
  request: WebhookRequestFn,
  subscriptionId: string,
  graceSeconds = 86400,
): Promise<WebhookSubscription> {
  return (await request(
    "POST",
    `/v1/webhooks/${encodeURIComponent(subscriptionId)}/rotate-secret`,
    { body: { grace_seconds: graceSeconds } },
  )) as WebhookSubscription;
}

/** One page of the delivery log for a subscription. */
export async function listWebhookDeliveries(
  request: WebhookRequestFn,
  subscriptionId: string,
  options: ListDeliveriesOptions = {},
): Promise<WebhookDeliveriesPage> {
  return (await request(
    "GET",
    `/v1/webhooks/${encodeURIComponent(subscriptionId)}/deliveries`,
    {
      query: {
        status: options.status,
        limit: options.limit ?? 50,
        cursor: options.cursor,
      },
    },
  )) as WebhookDeliveriesPage;
}

/** Queue a fresh delivery of a dead/delivered event. */
export async function redeliverWebhook(
  request: WebhookRequestFn,
  subscriptionId: string,
  deliveryId: string,
): Promise<Record<string, unknown>> {
  return (await request(
    "POST",
    `/v1/webhooks/${encodeURIComponent(subscriptionId)}` +
      `/deliveries/${encodeURIComponent(deliveryId)}/redeliver`,
  )) as Record<string, unknown>;
}
