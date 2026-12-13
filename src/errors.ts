/**
 * Typed errors for the Tymeline SDK.
 *
 * The REST API reports failures as `{code, message, request_id}`; the
 * client maps those onto the classes below so callers can branch on
 * `instanceof` instead of parsing status codes. Unknown fields in error
 * bodies are ignored, keeping the SDK forward-compatible.
 */

export interface TymelineErrorOptions {
  status?: number;
  code?: number | string;
  requestId?: string;
  /** Milliseconds the server asked us to wait (Retry-After), if any. */
  retryAfterMs?: number;
  /** Epoch seconds at which a rate-limit window resets, if known. */
  reset?: number;
  cause?: unknown;
}

/**
 * Plain-object form of an error, mirroring the Python SDK's
 * `to_dict()`: `{status, code, message, request_id, error_type}`.
 * Rate-limit errors add `reset` and `retry_after` (seconds).
 */
export interface TymelineErrorDict {
  status: number;
  code: number | string;
  message: string;
  request_id: string | null;
  error_type: string;
  reset?: number | null;
  retry_after?: number | null;
  /** Handover validation detail, when present. */
  missing_fields?: string[];
  unknown_ids?: string[];
  invalid_fields?: string[];
}

export class TymelineError extends Error {
  /** HTTP status, or 0 when no HTTP response was involved. */
  readonly status: number;
  /** Server error code (mirrors the HTTP status on Tymeline servers). */
  readonly code: number | string;
  /** Server request id for support/debugging, when provided. */
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly reset?: number;

  constructor(message: string, options: TymelineErrorOptions = {}) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = new.target.name;
    this.status = options.status ?? 0;
    this.code = options.code ?? this.status;
    if (options.requestId !== undefined) this.requestId = options.requestId;
    if (options.retryAfterMs !== undefined)
      this.retryAfterMs = options.retryAfterMs;
    if (options.reset !== undefined) this.reset = options.reset;
  }

  /** Plain-object form, mirroring the Python SDK's `to_dict()`. */
  toDict(): TymelineErrorDict {
    return {
      status: this.status,
      code: this.code,
      message: this.message,
      request_id: this.requestId ?? null,
      error_type: this.name,
    };
  }
}

/** 401 — missing or invalid API key. */
export class TymelineAuthError extends TymelineError {}

/** 403 — the key lacks the required scope, project or principal binding. */
export class TymelinePermissionError extends TymelineError {}

/** 404 — the requested record does not exist (or is not visible). */
export class TymelineNotFoundError extends TymelineError {}

/** 400/422 — the request failed schema or semantic validation. */
export class TymelineValidationError extends TymelineError {}

/**
 * 422 from the structured handover endpoint: the payload
 * was incomplete or referenced unknown records. Carries the server's
 * field lists explicitly so callers can repair the payload.
 */
export class TymelineHandoverValidationError extends TymelineValidationError {
  readonly missingFields: string[];
  readonly unknownIds: string[];
  readonly invalidFields: string[];

  constructor(
    message: string,
    options: TymelineErrorOptions & {
      missingFields?: string[];
      unknownIds?: string[];
      invalidFields?: string[];
    } = {},
  ) {
    super(message, options);
    this.missingFields = options.missingFields ?? [];
    this.unknownIds = options.unknownIds ?? [];
    this.invalidFields = options.invalidFields ?? [];
  }

  override toDict(): TymelineErrorDict {
    return {
      ...super.toDict(),
      missing_fields: this.missingFields,
      unknown_ids: this.unknownIds,
      invalid_fields: this.invalidFields,
    };
  }
}

/** 429 — rate limited. `reset` is the window reset (epoch seconds). */
export class TymelineRateLimitError extends TymelineError {
  override toDict(): TymelineErrorDict {
    return {
      ...super.toDict(),
      reset: this.reset ?? null,
      retry_after:
        this.retryAfterMs !== undefined ? this.retryAfterMs / 1000: null,
    };
  }
}

/** 5xx — the server failed; the request may be safe to retry later. */
export class TymelineServerError extends TymelineError {}

/** The request never completed: DNS, connection, TLS or timeout failure. */
export class TymelineNetworkError extends TymelineError {
  constructor(message: string, options: TymelineErrorOptions = {}) {
    super(message, {
      ...options,
      status: 0,
      code: options.code ?? "network_error",
    });
  }
}

/**
 * Raised internally when a capture filter drops content entirely.
 * Write methods convert this into a `{filtered: true}` result rather
 * than throwing, mirroring the Python SDK.
 */
export class CaptureFiltered extends TymelineError {
  constructor(message: string) {
    super(message, { status: 0, code: "capture_filtered" });
  }
}

function headerValue(
  headers: unknown,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    const value = (getter as (n: string) => string | null).call(headers, name);
    return value ?? undefined;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(
      headers as Record<string, unknown>,
    )) {
      if (key.toLowerCase() === name.toLowerCase()) {
        return Array.isArray(value) ? String(value[0]) : String(value);
      }
    }
  }
  return undefined;
}

/** Parse a Retry-After header (delta-seconds or HTTP date) into ms. */
export function parseRetryAfterMs(
  headers: unknown,
  now: number = Date.now(),
): number | undefined {
  const raw = headerValue(headers, "retry-after");
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

/** Parse a RateLimit-Reset header (epoch seconds) into epoch seconds. */
export function parseRateLimitReset(
  headers: unknown,
): number | undefined {
  const raw = headerValue(headers, "ratelimit-reset");
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value: undefined;
}

function extractMessage(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    if (typeof record.message === "string" && record.message)
      return record.message;
    // OAuth token-endpoint failures use RFC 6749
    // {error, error_description} bodies.
    if (
      typeof record.error_description === "string" &&
      record.error_description
    )
      return record.error_description;
    const detail = record.detail;
    if (typeof detail === "string" && detail) return detail;
    if (Array.isArray(detail) && detail.length > 0) {
      const first = detail[0] as Record<string, unknown> | undefined;
      if (first && typeof first.msg === "string") return first.msg;
    }
    if (typeof record.error === "string" && record.error) return record.error;
  }
  return `Tymeline request failed with HTTP ${status}`;
}

/** Build the typed error for a non-2xx HTTP response. */
export function errorFromHttp(
  status: number,
  body: unknown,
  headers: unknown,
): TymelineError {
  const record =
    body && typeof body === "object"
      ? (body as Record<string, unknown>)
      : {};
  const requestId =
    typeof record.request_id === "string"
      ? record.request_id
      : headerValue(headers, "x-request-id");
  const options: TymelineErrorOptions = {
    status,
    code:
      typeof record.code === "number" || typeof record.code === "string"
        ? record.code
        : typeof record.error === "string"
          ? record.error
          : status,
    requestId,
    retryAfterMs: parseRetryAfterMs(headers),
    reset: parseRateLimitReset(headers),
  };
  const message = extractMessage(body, status);
  if (
    status === 422 &&
    ("missing_fields" in record ||
      "unknown_ids" in record ||
      "invalid_fields" in record)
  ) {
    const list = (value: unknown): string[] =>
      Array.isArray(value) ? value.map(String) : [];
    return new TymelineHandoverValidationError(message, {
      ...options,
      missingFields: list(record.missing_fields),
      unknownIds: list(record.unknown_ids),
      invalidFields: list(record.invalid_fields),
    });
  }
  if (status === 401) return new TymelineAuthError(message, options);
  if (status === 403) return new TymelinePermissionError(message, options);
  if (status === 404) return new TymelineNotFoundError(message, options);
  if (status === 429) return new TymelineRateLimitError(message, options);
  if (status >= 400 && status < 500)
    return new TymelineValidationError(message, options);
  if (status >= 500) return new TymelineServerError(message, options);
  return new TymelineError(message, options);
}
