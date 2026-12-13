/**
 * Public types for the Tymeline TypeScript SDK.
 *
 * Responses are returned as the server's raw JSON objects (unknown
 * fields preserved) and typed loosely, so additive server changes do
 * not break older SDKs.
 */

import type { TymelineErrorDict } from "./errors.js";

/**
 * The seven canonical body sections of a Tymeline record, plus any
 * additional sections a caller chooses to include. Missing sections
 * are rendered as "None" by the server.
 */
export interface Sections {
  Action?: string;
  Reason?: string;
  Execution?: string;
  Outcome?: string;
  Decisions?: string;
  "Outstanding actions"?: string;
  "Next agent instructions"?: string;
  [section: string]: string | undefined;
}

export type EventType =
  | "timeline_event"
  | "decision"
  | "task"
  | "dependency"
  | "reference"
  | "summary"
  | "state"
  | "preference"
  | (string & {});

export type EventStatus =
  | "planned"
  | "started"
  | "completed"
  | "failed"
  | "blocked"
  | "verified"
  | (string & {});

export type Sensitivity = "normal" | "sensitive" | (string & {});

/** Typed relationships from a record to other Tymeline ids. */
export interface Relationships {
  [verb: string]: string[];
}

export interface RememberOptions {
  projectId: string;
  type: EventType;
  sections: Sections;
  title?: string;
  status?: EventStatus;
  sensitivity?: Sensitivity;
  relationships?: Relationships;
  tags?: string[];
  sessionId?: string;
  /** ISO-8601 UTC timestamp; defaults to the server's clock. */
  timestamp?: string;
  /**
   * Idempotency key for this logical write. Generated as
   * `${agentId}:${uuid}` when omitted and reused across retries and
   * spool replay, so a retried write never duplicates a record.
   */
  idempotencyKey?: string;
}

export type AppendTimelineOptions = Omit<RememberOptions, "type">;

export interface RecordEventOptions {
  type?: EventType;
  status?: EventStatus;
  sensitivity?: Sensitivity;
  sessionId?: string;
  relationships?: Relationships;
  tags?: string[];
  timestamp?: string;
  idempotencyKey?: string;
}

export interface RememberGlobalOptions {
  reason?: string;
  sensitivity?: Sensitivity;
  sessionId?: string;
  idempotencyKey?: string;
}

export interface SearchFilters {
  projectId?: string;
  type?: EventType;
  status?: EventStatus;
  agentId?: string;
  includeArchived?: boolean;
  limit?: number;
  /** "hybrid" selects hybrid ranking (vector similarity
   * under the active embedding model; no cursor pagination). */
  mode?: "keyword" | "hybrid";
}

export interface TimelineFilters {
  type?: EventType;
  status?: EventStatus;
  agentId?: string;
  fromTs?: string;
  toTs?: string;
  cursor?: string;
  limit?: number;
}

/** Acknowledgement returned for a durably written event. */
export interface Ack {
  tymeline_id: string;
  path?: string;
  sha256?: string;
  duplicate?: boolean;
  /** the write was a session boundary deduplicated to the
   * canonical boundary record (`tymeline_id` is the canonical id). */
  boundary_deduped?: boolean;
  /** an offline boundary write was adopted as canonical. */
  boundary_adopted?: boolean;
  /** the write landed after orphan closure; a handover
   * correction entry with this id reconciles it. */
  correction_id?: string;
  [key: string]: unknown;
}

/** A write that could not be delivered and was queued in the spool. */
export interface SpooledResult {
  spooled: true;
  spool_id: string;
  idempotency_key: string;
  [key: string]: unknown;
}

/** A write dropped by a capture exclusion pattern; nothing was sent. */
export interface FilteredResult {
  filtered: true;
}

export type WriteResult = Ack | SpooledResult | FilteredResult;

export interface PromotionResult {
  id?: string;
  approval_id?: string;
  status?: string;
  [key: string]: unknown;
}

export interface RememberGlobalResult {
  event?: Ack | null;
  promotion?: PromotionResult | SpooledResult | FilteredResult | null;
  spooled?: boolean;
  spool_id?: string;
  idempotency_key?: string;
  filtered?: boolean;
  [key: string]: unknown;
}

/** One in-progress task entry in a structured handover. */
export interface InProgressEntry {
  taskId: string;
  status: string;
}

/**
 * Structured handover payload. All fields are required by
 * the server except `failedApproaches`; the SDK defaults omitted lists
 * to `[]`, but `nextAgentInstructions` must be supplied (its absence
 * is reported in the 422 `missingFields`).
 */
export interface HandoverPayload {
  completed?: string[];
  inProgress?: InProgressEntry[];
  decisions?: string[];
  blockers?: string[];
  outstanding?: string[];
  nextAgentInstructions?: string;
  failedApproaches?: string[];
}

/** A structured handover record as returned by the server. */
export interface HandoverResult {
  handover_id?: string;
  id?: string;
  session_id?: string;
  project_id?: string;
  agent_id?: string;
  partial?: boolean;
  derived?: boolean;
  duplicate?: boolean;
  manifest_sha256?: string;
  continues?: string[];
  supersedes?: string[];
  completed?: string[];
  in_progress?: { task_id: string; status: string }[];
  decisions?: string[];
  blockers?: string[];
  outstanding?: string[];
  next_agent_instructions?: string;
  failed_approaches?: string[];
  corrections?: unknown[];
  session?: SessionRecord;
  [key: string]: unknown;
}

/** The briefing's continuity section. */
export interface ContinuityInfo {
  latest_handover?: HandoverResult | null;
  orphaned_sessions?: Record<string, unknown>[];
  active_sessions?: Record<string, unknown>[];
  conflicts?: Record<string, unknown>[];
  [key: string]: unknown;
}

/**
 * Continuity resume view: the briefing plus the inherited
 * work. When `partialWarning` is true the latest handover is a
 * server-derived partial and `outstanding` is inferred, never the
 * departing agent's confirmed intent.
 */
export interface ResumeInfo {
  briefing: Briefing;
  latestHandover: HandoverResult | null;
  outstanding: string[];
  outstandingInferred: boolean;
  nextAgentInstructions: string;
  partialWarning: boolean;
  orphanedSessions: Record<string, unknown>[];
  conflicts: Record<string, unknown>[];
  activeSessions: Record<string, unknown>[];
  blockers: string[];
  inProgress: InProgressEntry[];
  completed: string[];
  decisions: string[];
  failedApproaches: string[];
  corrections: string[];
  briefingManifestSha256?: string;
}

/** Options for opening a server session. */
export interface CreateSessionOptions {
  /** Manifest hash of the briefing the session starts from. */
  briefingManifestSha256?: string;
}

/** Options for a structured handover call. */
export interface StructuredHandoverOptions {
  /** Project of the session (used for offline replay fallback). */
  projectId?: string;
}

/** Options for `flushSpool`. */
export interface FlushSpoolOptions {
  /** Supersede partial handovers when replay lands corrections.
   * Defaults to the client's `supersedeCorrections` (true). */
  supersedeCorrections?: boolean;
}

/** A correction reconciled during spool replay. */
export interface CorrectionResult {
  session_id: string;
  correction_ids: string[];
  superseding_handover_id?: string;
  supersedes?: string[];
  error?: TymelineErrorDict;
}

/** A partial handover superseded during spool replay. */
export interface SupersedingHandoverResult {
  session_id: string;
  handover_id?: string;
  supersedes: string[];
  correction_ids: string[];
}

/** An offline session boundary adopted as canonical during replay. */
export interface AdoptedSessionResult {
  session_id?: string;
  boundary: "start" | "end" | null;
  tymeline_id?: string;
}

export interface EventRecord {
  frontmatter: Record<string, unknown>;
  sections: Sections;
  path: string;
  [key: string]: unknown;
}

export interface SearchResultItem {
  tymeline_id: string;
  path: string;
  timestamp: string;
  status: string;
  provenance?: unknown;
  /** Hybrid mode: combined score and its components. */
  score?: number;
  score_components?: {
    full_text: number;
    vector: number;
    recency: number;
    importance: number;
  };
  [key: string]: unknown;
}

export interface SearchResponse {
  results: SearchResultItem[];
  next_cursor?: string | null;
  /** Search metadata: mode, weights version, active embedding
   * model, and whether ranking degraded (provider outage). */
  search?: {
    mode?: string;
    weights_version?: string;
    embedding_model?: string | null;
    degraded?: boolean;
  };
  [key: string]: unknown;
}

export interface TimelineItem {
  tymeline_id: string;
  path: string;
  timestamp: string;
  type: string;
  status: string;
  agent_id: string;
  [key: string]: unknown;
}

export interface TimelinePage {
  items: TimelineItem[];
  next_cursor: string | null;
  [key: string]: unknown;
}

export interface ProjectState {
  [key: string]: unknown;
}

/** Pre-execution briefing derived deterministically from the vault. */
export interface Briefing {
  project_id?: string;
  events_recorded?: number;
  stale?: boolean;
  generated_from?: string;
  decisions_in_force?: unknown[];
  outstanding_actions?: unknown[];
  blockers?: unknown[];
  conflicts?: Record<string, unknown>[];
  continuity?: ContinuityInfo;
  recommended_next_action?: string;
  [key: string]: unknown;
}

export interface VerifyResult {
  [key: string]: unknown;
}

export interface HealthResult {
  status: string;
  index_lag?: boolean;
  [key: string]: unknown;
}

/**
 * Per-entry flush outcome, mirroring the Python SDK: "replayed"
 * (delivered and acked), "dead" (permanently rejected, moved to the
 * dead-letter file) or "pending" (still queued — either this entry
 * hit a retryable failure or an earlier one stopped the flush).
 */
export type FlushEntryStatus = "replayed" | "dead" | "pending";

export interface FlushEntryResult {
  spool_id: string;
  kind: string;
  status: FlushEntryStatus;
  tymeline_id?: string;
  session_id?: string;
  /** The canonical boundary record id (boundary dedup/adoption). */
  canonical_tymeline_id?: string;
  boundary_deduped?: boolean;
  boundary_adopted?: boolean;
  /** Set when the write landed after orphan closure. */
  correction_id?: string;
  /** The full handover that superseded the partial, when recorded. */
  superseding_handover_id?: string;
  error?: TymelineErrorDict;
}

export interface FlushResult {
  replayed: number;
  dead_lettered: number;
  remaining: number;
  results: FlushEntryResult[];
  /** corrections reconciled during this flush. */
  corrections: CorrectionResult[];
  /** partial handovers superseded during this flush. */
  superseding_handovers: SupersedingHandoverResult[];
  /** offline boundaries adopted as canonical. */
  adopted_sessions: AdoptedSessionResult[];
}

/** Minimal fetch surface the client depends on (injectable for tests). */
export interface FetchResponseLike {
  status: number;
  headers?: unknown;
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
}

export interface FetchInitLike {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type FetchFn = (
  url: string,
  init: FetchInitLike,
) => Promise<FetchResponseLike>;

/**
 * Authorisation scopes. `promote` is human-only;
 * `promote-propose` lets an agent propose promotions for human approval.
 */
export type Scope =
  | "read"
  | "write"
  | "promote-propose"
  | "promote"
  | (string & {});

export type AgentKind = "agent" | "human" | (string & {});

/** OAuth token pair as returned by `/oauth/token` (unknown fields kept). */
export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  [key: string]: unknown;
}

/** Returns the current OAuth access token; called before every request. */
export type TokenProvider = () => string | Promise<string>;

/**
 * Refreshes the access token after a 401. Return the new access token,
 * a full token pair, or nothing after updating the token provider's
 * store.
 */
export type TokenRefresher = () =>
  | string
  | TokenResponse
  | void
  | Promise<string | TokenResponse | void>;

/** Receives each rotated token pair so the caller can persist it. */
export type TokenRefreshCallback = (
  tokens: TokenResponse,
) => void | Promise<void>;

export interface RegisterAgentOptions {
  agentId: string;
  kind?: AgentKind;
  displayName?: string;
  owner?: string;
  model?: string;
  provider?: string;
  capabilities?: string[];
  scopes?: Scope[];
  /** Per-project scope narrowing: project id → scopes. */
  projectScopes?: Record<string, Scope[]>;
}

/** A registry entry as returned by the server (unknown fields kept). */
export interface AgentEntry {
  agent_id: string;
  kind?: string;
  display_name?: string | null;
  owner?: string | null;
  model?: string | null;
  provider?: string | null;
  capabilities?: string[];
  scopes?: string[];
  project_scopes?: Record<string, string[]>;
  status?: string;
  [key: string]: unknown;
}

export interface AgentListResponse {
  agents: AgentEntry[];
  [key: string]: unknown;
}

export interface UpdateAgentOptions {
  status?: "active" | "disabled" | (string & {});
  scopes?: Scope[];
  projectScopes?: Record<string, Scope[]>;
  displayName?: string;
  capabilities?: string[];
}

export interface IssueKeyOptions {
  scopes: Scope[];
  /** Restrict the key to these projects; omit for the server default. */
  projects?: string[];
  projectScopes?: Record<string, Scope[]>;
  label?: string;
}

/** A freshly issued or rotated key; `api_key` is shown only here. */
export interface IssuedKey {
  key_id: string;
  api_key: string;
  scopes?: string[];
  projects?: string[] | null;
  created_at?: string;
  [key: string]: unknown;
}

/** Key metadata as listed by the server (never the secret). */
export interface KeyMetadata {
  key_id: string;
  scopes?: string[];
  projects?: string[] | null;
  created_at?: string;
  last_used_at?: string | null;
  status?: string;
  [key: string]: unknown;
}

export interface KeyListResponse {
  keys: KeyMetadata[];
  [key: string]: unknown;
}

export interface RotateKeyOptions {
  /** Keep the old key valid this long; omit for the server default. */
  graceSeconds?: number;
}

/** The server's revocation receipt for a revoked key. */
export interface RevokeKeyResult {
  key_id?: string;
  principal_id?: string;
  revoked_at?: string;
  [key: string]: unknown;
}

/** A server-issued session record (unknown fields kept). */
export interface SessionRecord {
  session_id: string;
  principal_id?: string;
  agent_id?: string;
  project_id?: string;
  created_at?: string;
  last_seen?: string;
  ended_at?: string | null;
  orphaned_at?: string | null;
  status?: string;
  state?: string;
  start_record_id?: string | null;
  end_record_id?: string | null;
  handover_id?: string | null;
  partial_handover_id?: string | null;
  briefing_manifest_sha256?: string;
  adopted_from_spool?: boolean;
  corrections?: string[];
  status_history?: { status: string; at: string }[];
  [key: string]: unknown;
}

/** Response of `GET /v1/projects/{id}/sessions`. */
export interface SessionListResponse {
  project_id: string;
  sessions: SessionRecord[];
  [key: string]: unknown;
}

/** Response of `POST /v1/sessions/sweep`. */
export interface SweepResult {
  orphaned: string[];
  closed_partial: string[];
  partial_handovers: Record<string, string>;
  swept_at?: string;
  threshold_seconds?: number;
  [key: string]: unknown;
}

export interface ClientOptions {
  /** Base URL of the Tymeline server. Default "http://127.0.0.1:8765". */
  baseUrl?: string;
  /**
   * Agent API key, sent as `X-API-Key`. Pass exactly one of `apiKey`,
   * `accessToken` or `tokenProvider`.
   */
  apiKey?: string;
  /** Static OAuth access token, sent as `Authorization: Bearer`. */
  accessToken?: string;
  /** Callable returning the current access token (sync or async). */
  tokenProvider?: TokenProvider;
  /**
   * Called once after a 401 to obtain a fresh token; the request then
   * retries once. Takes precedence over the OAuth refresh settings.
   */
  tokenRefresher?: TokenRefresher;
  /** OAuth refresh token enabling refresh through the OAuth helper. */
  refreshToken?: string;
  /** OAuth client id used with `refreshToken` for token refresh. */
  oauthClientId?: string;
  /**
   * Receives rotated token pairs for persistence. If it throws, the
   * error propagates instead of the retry.
   */
  onTokenRefresh?: TokenRefreshCallback;
  /** Principal id events are attributed to (agent or human id). */
  agentId: string;
  /**
   * Path of the offline spool file. Defaults to
   * `$TYMELINE_SPOOL_PATH` or `~/.tymeline/spool.jsonl`.
   * Pass `false` to disable spooling (writes then throw when offline).
   */
  spoolPath?: string | false;
  /**
   * Content matching any of these patterns is dropped entirely:
   * the write returns `{filtered: true}` and nothing is sent or spooled.
   */
  excludePatterns?: (RegExp | string)[];
  /** Per-request timeout in milliseconds. Default 10000. */
  timeoutMs?: number;
  /** Retries after the first attempt for retryable failures. Default 4. */
  maxRetries?: number;
  /**
   * Default session heartbeat interval in milliseconds.
   * Default 60000; 0 disables heartbeats.
   */
  heartbeatIntervalMs?: number;
  /**
   * Whether spool replay supersedes partial handovers when a late
   * write lands a correction. Default true.
   */
  supersedeCorrections?: boolean;
  /** Injectable fetch implementation; defaults to the global fetch. */
  fetchFn?: FetchFn;
}
