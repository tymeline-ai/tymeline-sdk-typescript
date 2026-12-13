/**
 * Tymeline API client (REST /v1).
 *
 * Authentication: pass exactly one of `apiKey` (sent as
 * `X-API-Key`; the usual agent credential), `accessToken` (a static
 * OAuth access token) or `tokenProvider` (a callable returning the
 * current access token, awaited before every request); token
 * authentication uses `Authorization: Bearer`. On a 401 the client
 * attempts one token refresh — via `tokenRefresher` when given,
 * otherwise via the OAuth helper when `oauthClientId` and
 * `refreshToken` are configured — and retries the request once.
 * Rotated token pairs are reported through `onTokenRefresh`.
 *
 * Behaviour mirrors the Python SDK:
 *
 * - capture filters run before anything leaves the process: exclusion
 *   patterns drop a write entirely (`{filtered: true}`), secret-shaped
 *   strings are redacted from titles, section values and reasons;
 * - every logical write carries an idempotency key
 *   (`${agentId}:${uuid}`) that is reused across retries and spool
 *   replay, so retried writes never duplicate records;
 * - 429/503/5xx and network failures retry with exponential backoff
 *   (200ms * 2^attempt + jitter, capped at 5s), honouring
 *   `Retry-After` and `RateLimit-Reset`; other 4xx never retry;
 * - writes that still cannot be delivered because the network is
 *   down (or the server keeps answering 429/503) are appended to the
 *   durable spool and return `{spooled: true, ...}`; other 5xx throw
 *   {@link TymelineServerError}. Reads throw
 *   {@link TymelineNetworkError} when offline.
 */

import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

import {
  buildHandoverBody,
  buildResumeInfo,
  mergeSupersedePayload,
  prepareHandoverBody,
  pruneUnknownIds,
  replayRecordInfo,
  resolveHandoverRefs,
} from "./continuity.js";
import {
  assembleContext,
  getBriefingWithSummary,
  type BriefingOptions,
  type ContextRequest,
  type ContextResponse,
} from "./context.js";
import {
  approveGraphEdge,
  decideGraphApproval,
  editRelationship,
  graphCommunities,
  graphImportance,
  graphNeighbours,
  graphPath,
  graphSubgraph,
  listGraphApprovals,
  proposeGraphEdge,
  rejectGraphEdge,
  type CommunitiesOptions,
  type CommunitiesResponse,
  type GraphApproval,
  type GraphApprovalsResponse,
  type ImportanceOptions,
  type ImportanceResponse,
  type NeighboursOptions,
  type NeighboursResponse,
  type PathOptions,
  type PathResponse,
  type RelationshipEditResult,
  type SubgraphOptions,
  type SubgraphResponse,
} from "./graph.js";
import {
  createWebhook,
  deleteWebhook,
  getWebhook,
  listWebhookDeliveries,
  listWebhooks,
  redeliverWebhook,
  rotateWebhookSecret,
  updateWebhook,
  webhookEventTypes,
  type CreateWebhookOptions,
  type ListDeliveriesOptions,
  type ListWebhooksOptions,
  type UpdateWebhookOptions,
  type WebhookDeliveriesPage,
  type WebhookEventTypesResponse,
  type WebhookSubscription,
} from "./webhooks.js";
import {
  CaptureFiltered,
  TymelineAuthError,
  TymelineError,
  TymelineHandoverValidationError,
  TymelineNetworkError,
  TymelineNotFoundError,
  errorFromHttp,
} from "./errors.js";
import { refreshTokens } from "./oauth.js";
import { redactSecrets } from "./redaction.js";
import { Session, type SessionOptions } from "./session.js";
import { Spool, type SpoolEntry } from "./spool.js";
import type {
  Ack,
  AgentEntry,
  AgentListResponse,
  AppendTimelineOptions,
  Briefing,
  ClientOptions,
  CreateSessionOptions,
  EventRecord,
  FetchFn,
  FetchResponseLike,
  FilteredResult,
  FlushEntryResult,
  FlushResult,
  FlushSpoolOptions,
  HandoverPayload,
  HandoverResult,
  HealthResult,
  IssueKeyOptions,
  IssuedKey,
  KeyListResponse,
  ProjectState,
  PromotionResult,
  RecordEventOptions,
  RegisterAgentOptions,
  RememberGlobalOptions,
  RememberGlobalResult,
  RememberOptions,
  ResumeInfo,
  RevokeKeyResult,
  RotateKeyOptions,
  SearchFilters,
  SearchResponse,
  Sections,
  SessionListResponse,
  SessionRecord,
  SpooledResult,
  StructuredHandoverOptions,
  SweepResult,
  TimelineFilters,
  TimelinePage,
  TokenProvider,
  TokenRefreshCallback,
  TokenRefresher,
  TokenResponse,
  UpdateAgentOptions,
  VerifyResult,
  WriteResult,
} from "./types.js";
import { USER_AGENT } from "./version.js";

export { API_VERSION, VERSION } from "./version.js";
const DEFAULT_BASE_URL = "http://127.0.0.1:8765";
const GLOBAL_MEMORY_FILE = "CROSS_PROJECT_MEMORY.md";
const BACKOFF_BASE_MS = 200;
const BACKOFF_CAP_MS = 5000;

type QueryValue = string | number | boolean | undefined | null;

interface RequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  query?: Record<string, QueryValue>;
  /** Per-call extra headers (e.g. BYOK X-LLM-API-Key); auth wins. */
  headers?: Record<string, string>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultSpoolPath(agentId: string): string {
  const fromEnv = process.env.TYMELINE_SPOOL_PATH;
  if (fromEnv) return fromEnv;
  const safe = String(agentId).replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(os.homedir(), ".tymeline", `spool-${safe}.jsonl`);
}

function compilePatterns(
  patterns: (RegExp | string)[] | undefined,
): RegExp[] {
  return (patterns ?? []).map((pattern) => {
    if (typeof pattern === "string") return new RegExp(pattern);
    // Drop stateful flags so repeated .test() calls are reliable.
    const flags = pattern.flags.replace(/[gy]/g, "");
    return new RegExp(pattern.source, flags);
  });
}

interface ReadBody {
  /** Parsed JSON value, or undefined when the body was not JSON. */
  parsed: unknown;
  /** Raw body text ("" when only a json() body was available). */
  rawText: string;
  isJson: boolean;
}

async function readResponseBody(
  response: FetchResponseLike,
): Promise<ReadBody> {
  if (typeof response.text === "function") {
    const rawText = await response.text();
    if (!rawText) return { parsed: undefined, rawText, isJson: false };
    try {
      return { parsed: JSON.parse(rawText) as unknown, rawText, isJson: true };
    } catch {
      return { parsed: undefined, rawText, isJson: false };
    }
  }
  if (typeof response.json === "function") {
    try {
      return { parsed: await response.json(), rawText: "", isJson: true };
    } catch {
      return { parsed: undefined, rawText: "", isJson: false };
    }
  }
  return { parsed: undefined, rawText: "", isJson: false };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build a request body from entries, dropping undefined values. */
function compactBody(
  entries: [string, unknown][],
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) body[key] = value;
  }
  return body;
}

export class TymelineClient {
  readonly baseUrl: string;
  readonly agentId: string;
  private readonly apiKey?: string;
  private accessToken?: string;
  private refreshTokenValue?: string;
  private refreshedToken?: string;
  private readonly tokenProvider?: TokenProvider;
  private readonly tokenRefresher?: TokenRefresher;
  private readonly oauthClientId?: string;
  private readonly onTokenRefresh?: TokenRefreshCallback;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  /** Compiled capture exclusion patterns (used by session notes). */
  readonly excludePatterns: RegExp[];
  private readonly spool: Spool | null;
  /** Default session heartbeat interval in ms (0 disables). */
  readonly heartbeatIntervalMs: number;
  /** Whether replay supersedes partial handovers on corrections. */
  readonly supersedeCorrections: boolean;

  constructor(options: ClientOptions) {
    if (!options) {
      throw new TypeError("TymelineClient requires options");
    }
    const credentials = [
      options.apiKey !== undefined ? "apiKey" : null,
      options.accessToken !== undefined ? "accessToken" : null,
      options.tokenProvider !== undefined ? "tokenProvider" : null,
    ].filter((name) => name !== null);
    if (credentials.length !== 1) {
      throw new TypeError(
        "TymelineClient requires exactly one of apiKey, accessToken " +
          `or tokenProvider (got: ${credentials.join(", ") || "none"})`,
      );
    }
    if (!options.agentId) {
      throw new TypeError("TymelineClient requires an agentId");
    }
    for (const [name, fn] of [
      ["tokenProvider", options.tokenProvider],
      ["tokenRefresher", options.tokenRefresher],
      ["onTokenRefresh", options.onTokenRefresh],
    ] as const) {
      if (fn !== undefined && typeof fn !== "function") {
        throw new TypeError(`${name} must be a function`);
      }
    }
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.accessToken = options.accessToken;
    this.refreshTokenValue = options.refreshToken;
    this.tokenProvider = options.tokenProvider;
    this.tokenRefresher = options.tokenRefresher;
    this.oauthClientId = options.oauthClientId;
    this.onTokenRefresh = options.onTokenRefresh;
    this.agentId = options.agentId;
    this.fetchFn =
      options.fetchFn ??
      ((url, init) =>
        globalThis.fetch(url, init) as Promise<FetchResponseLike>);
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 4));
    this.excludePatterns = compilePatterns(options.excludePatterns);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 60000;
    this.supersedeCorrections = options.supersedeCorrections ?? true;
    this.spool =
      options.spoolPath === false
        ? null
        : new Spool(options.spoolPath ?? defaultSpoolPath(this.agentId));
  }

  // -- writes --------------------------------------------------------------

  /** Record a memory event of any type. */
  async remember(options: RememberOptions): Promise<WriteResult> {
    const prepared = this.prepareEvent(options);
    if ("filtered" in prepared) return prepared;
    return this.writeEvent(prepared.body, prepared.idempotencyKey);
  }

  /** Append a timeline event (type `timeline_event`). */
  async appendTimeline(
    options: AppendTimelineOptions,
  ): Promise<WriteResult> {
    return this.remember({ ...options, type: "timeline_event" });
  }

  /** Compatibility alias with positional arguments, as in the Python SDK. */
  async recordEvent(
    projectId: string,
    title: string,
    sections: Sections,
    options: RecordEventOptions = {},
  ): Promise<WriteResult> {
    return this.remember({
      projectId,
      title,
      sections,
      type: options.type ?? "timeline_event",
      status: options.status,
      sensitivity: options.sensitivity,
      sessionId: options.sessionId,
      relationships: options.relationships,
      tags: options.tags,
      timestamp: options.timestamp,
      idempotencyKey: options.idempotencyKey,
    });
  }

  /**
   * Capture content intended for global memory. The event is recorded
   * in the project (sensitive by default) and a promotion is proposed;
   * nothing reaches global memory without human approval (Q4).
   */
  async rememberGlobal(
    projectId: string,
    title: string,
    sections: Sections,
    options: RememberGlobalOptions = {},
  ): Promise<RememberGlobalResult> {
    const idempotencyKey =
      options.idempotencyKey ?? this.newIdempotencyKey();
    let body: Record<string, unknown>;
    let cleanReason: string;
    try {
      ({ body } = this.buildEvent(
        {
          projectId,
          type: "timeline_event",
          title,
          sections,
          sensitivity: options.sensitivity ?? "sensitive",
          sessionId: options.sessionId,
        },
        idempotencyKey,
      ));
      cleanReason = this.prepareReason(options.reason ?? "");
    } catch (error) {
      if (error instanceof CaptureFiltered) return { filtered: true };
      throw error;
    }
    const payload: Record<string, unknown> = {
      event: body,
      promotion: {
        target_file: GLOBAL_MEMORY_FILE,
        reason: cleanReason,
      },
      idempotency_key: idempotencyKey,
    };
    let event: Ack;
    try {
      event = await this.postEvent(body, idempotencyKey);
    } catch (error) {
      const spooled = this.spoolWrite(
        "remember_global",
        payload,
        idempotencyKey,
        error,
      );
      return { ...spooled, event: null, promotion: null };
    }
    const promotionPayload = {
      source_ids: [event.tymeline_id],
      target_file: GLOBAL_MEMORY_FILE,
      reason: cleanReason,
    };
    try {
      const promotion = (await this.request("POST", "/v1/promotions", {
        body: promotionPayload,
      })) as PromotionResult;
      return { event, promotion };
    } catch (error) {
      const spooled = this.spoolWrite(
        "promotion",
        promotionPayload,
        idempotencyKey,
        error,
      );
      return {
        event,
        promotion: null,
        spooled: true,
        spool_id: spooled.spool_id,
        idempotency_key: idempotencyKey,
      };
    }
  }

  /**
   * Propose promoting records into a global memory file
   * (human-approved). Requires the `promote-propose` scope; without it
   * the server answers 403 and a {@link TymelinePermissionError} is
   * thrown (the proposal is not spooled). Local agent keys are granted
   * `promote-propose` by default; hosted keys need an explicit grant
   *.
   */
  async proposePromotion(
    sourceIds: string[],
    target = GLOBAL_MEMORY_FILE,
    reason = "",
  ): Promise<PromotionResult | SpooledResult | FilteredResult> {
    let cleanReason: string;
    try {
      cleanReason = this.prepareReason(reason);
    } catch (error) {
      if (error instanceof CaptureFiltered) return { filtered: true };
      throw error;
    }
    const payload = {
      source_ids: [...sourceIds],
      target_file: target,
      reason: cleanReason,
    };
    const idempotencyKey = this.newIdempotencyKey();
    try {
      return (await this.request("POST", "/v1/promotions", {
        body: payload,
      })) as PromotionResult;
    } catch (error) {
      return this.spoolWrite("promotion", payload, idempotencyKey, error);
    }
  }

  /**
   * Request a session handover package for a project. Without
   * `structured` this is the legacy simple call (the server derives
   * content from the session's records); with a structured payload
   * the completeness rules apply and failures throw
   * {@link TymelineHandoverValidationError}. Offline, the call spools
   * as a `handover` entry carrying the structured payload.
   */
  async createHandover(
    projectId: string,
    sessionId: string,
    structured?: HandoverPayload,
  ): Promise<HandoverResult | SpooledResult> {
    const idempotencyKey = this.newIdempotencyKey();
    const body: Record<string, unknown> = { session_id: sessionId };
    const spoolPayload: Record<string, unknown> = {
      project_id: projectId,
      session_id: sessionId,
    };
    if (structured !== undefined) {
      Object.assign(body, prepareHandoverBody(structured, this.excludePatterns));
      spoolPayload.structured = { ...body };
    }
    try {
      return (await this.request(
        "POST",
        `/v1/projects/${encodeURIComponent(projectId)}/handover`,
        { body },
      )) as HandoverResult;
    } catch (error) {
      return this.spoolWrite("handover", spoolPayload, idempotencyKey, error);
    }
  }

  // -- session continuity ---------------------------------------

  private async postStructuredHandover(
    sessionId: string,
    body: Record<string, unknown>,
  ): Promise<HandoverResult> {
    return (await this.request(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/handover`,
      { body },
    )) as HandoverResult;
  }

  /**
   * Record the structured handover for a session. Exactly
   * one full handover exists per session: a repeat call returns the
   * first with `duplicate: true`. A handover after a partial (orphan)
   * handover supersedes it. Incomplete payloads throw
   * {@link TymelineHandoverValidationError} carrying `missingFields`,
   * `unknownIds` and `invalidFields`, and are never spooled;
   * network/429/503 failures spool and replay in order (spool
   * references in the payload resolve to server ids at replay).
   */
  async createStructuredHandover(
    sessionId: string,
    payload: HandoverPayload,
    options: StructuredHandoverOptions = {},
  ): Promise<HandoverResult | SpooledResult> {
    const body = buildHandoverBody(payload, this.excludePatterns);
    const idempotencyKey = this.newIdempotencyKey();
    const spoolPayload: Record<string, unknown> = {
      project_id: options.projectId ?? null,
      session_id: sessionId,
      structured: body,
      session_endpoint: true,
    };
    const { resolved, unresolved } = resolveHandoverRefs(
      body,
      this.spool ? this.spool.ackedResults() : new Map(),
    );
    if (unresolved.length > 0) {
      if (!this.spool) {
        throw new TymelineNetworkError(
          "handover references spooled writes but spooling is disabled",
        );
      }
      const entry = this.spool.append("handover", spoolPayload, idempotencyKey);
      return {
        spooled: true,
        spool_id: entry.spool_id,
        idempotency_key: idempotencyKey,
      };
    }
    try {
      return await this.postStructuredHandover(sessionId, resolved);
    } catch (error) {
      return this.spoolWrite("handover", spoolPayload, idempotencyKey, error);
    }
  }

  /** Refresh a server session's `last_seen` (owner only). */
  async heartbeat(sessionId: string): Promise<SessionRecord> {
    return (await this.request(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
      { body: {} },
    )) as SessionRecord;
  }

  /** The project's latest handover (full structured record). */
  async getLatestHandover(projectId: string): Promise<HandoverResult> {
    return (await this.request(
      "GET",
      `/v1/projects/${encodeURIComponent(projectId)}/handover/latest`,
    )) as HandoverResult;
  }

  /** The handover recorded for one session, with corrections. */
  async getSessionHandover(sessionId: string): Promise<HandoverResult> {
    return (await this.request(
      "GET",
      `/v1/sessions/${encodeURIComponent(sessionId)}/handover`,
    )) as HandoverResult;
  }

  /** List a project's sessions, optionally filtered by state. */
  async listSessions(
    projectId: string,
    state?: string,
  ): Promise<SessionListResponse> {
    return (await this.request(
      "GET",
      `/v1/projects/${encodeURIComponent(projectId)}/sessions`,
      { query: { state } },
    )) as SessionListResponse;
  }

  /** Run the orphan sweep (human principals only). */
  async sweepSessions(projectId?: string): Promise<SweepResult> {
    return (await this.request("POST", "/v1/sessions/sweep", {
      body: projectId ? { project_id: projectId } : {},
    })) as SweepResult;
  }

  /**
   * Continuity resume view for a project: fetches the
   * briefing (lazily sweeping orphaned sessions) and the full latest
   * handover. When `partialWarning` is true, `outstanding` is
   * server-derived and must be treated as inferred.
   */
  async resume(projectId: string): Promise<ResumeInfo> {
    const briefing = await this.getBriefing(projectId);
    let latest: HandoverResult | null = null;
    if (briefing.continuity?.latest_handover) {
      try {
        latest = await this.getLatestHandover(projectId);
      } catch (error) {
        if (!(error instanceof TymelineNotFoundError)) throw error;
      }
    }
    return buildResumeInfo(briefing, latest);
  }

  /**
   * A capture session preloaded with the project's resume view:
   * starting it records the briefing manifest on the new server
   * session and makes inherited outstanding work available.
   */
  resumeSession(projectId: string, options: SessionOptions = {}): Session {
    return new Session(this, projectId, { resume: true, ...options });
  }

  // -- reads -----------------------------------------------------------------

  /** Fetch one record by its Tymeline id. */
  async recall(tymelineId: string): Promise<EventRecord> {
    return (await this.request(
      "GET",
      `/v1/events/${encodeURIComponent(tymelineId)}`,
    )) as EventRecord;
  }

  /** Search visible memories. With `mode: "hybrid"` the
   * server ranks by the published hybrid weights incl. vector
   * similarity under its active embedding model; results carry
   * score components and the response reports the model. */
  async searchMemory(
    query: string,
    filters: SearchFilters = {},
  ): Promise<SearchResponse> {
    return (await this.request("GET", "/v1/search", {
      query: {
        q: query,
        project_id: filters.projectId,
        type: filters.type,
        status: filters.status,
        agent_id: filters.agentId,
        include_archived: filters.includeArchived ? true: undefined,
        limit: filters.limit ?? 50,
        mode: filters.mode,
      },
    })) as SearchResponse;
  }

  /** Alias for {@link searchMemory}. */
  async search(
    query: string,
    filters: SearchFilters = {},
  ): Promise<SearchResponse> {
    return this.searchMemory(query, filters);
  }

  /** The derived PROJECT_STATE snapshot for a project. */
  async getProjectState(projectId: string): Promise<ProjectState> {
    return (await this.request(
      "GET",
      `/v1/projects/${encodeURIComponent(projectId)}/state`,
    )) as ProjectState;
  }

  /** Alias for {@link getProjectState}. */
  async getState(projectId: string): Promise<ProjectState> {
    return this.getProjectState(projectId);
  }

  /** Page through a project's timeline. */
  async getTimeline(
    projectId: string,
    filters: TimelineFilters = {},
  ): Promise<TimelinePage> {
    return (await this.request(
      "GET",
      `/v1/projects/${encodeURIComponent(projectId)}/timeline`,
      {
        query: {
          type: filters.type,
          status: filters.status,
          agent_id: filters.agentId,
          from_ts: filters.fromTs,
          to_ts: filters.toTs,
          cursor: filters.cursor,
          limit: filters.limit ?? 50,
        },
      },
    )) as TimelinePage;
  }

  /** Pre-execution briefing for a project. */
  async getBriefing(projectId: string): Promise<Briefing> {
    return (await this.request(
      "GET",
      `/v1/projects/${encodeURIComponent(projectId)}/briefing`,
    )) as Briefing;
  }

  /**
   * Assemble ranked context within a hard token budget:
   * whole blocks with provenance and why-selected; `debug: true`
   * adds per-candidate exclusion reasons without changing ranking.
   */
  async context(options: ContextRequest): Promise<ContextResponse> {
    return assembleContext(
      (method, path, requestOptions) =>
        this.request(method, path, requestOptions as RequestOptions),
      options,
    );
  }

  /**
   * Pre-execution briefing with the optional BYOK summary:
   * the key is sent as `X-LLM-API-Key` for this call only.
   */
  async briefing(
    projectId: string,
    options: BriefingOptions = {},
  ): Promise<Briefing> {
    return getBriefingWithSummary(
      (method, path, requestOptions) =>
        this.request(method, path, requestOptions as RequestOptions),
      projectId,
      options,
    );
  }

  // -- knowledge graph -----------------------------------------

  /** Bounded graph neighbourhood of a node, with edge provenance. */
  async graphNeighbours(
    nodeId: string,
    options: NeighboursOptions = {},
  ): Promise<NeighboursResponse> {
    return graphNeighbours(this.boundRequest(), nodeId, options);
  }

  /** Shortest graph path between two nodes, or `{found: false}`. */
  async graphPath(
    fromId: string,
    toId: string,
    options: PathOptions = {},
  ): Promise<PathResponse> {
    return graphPath(this.boundRequest(), fromId, toId, options);
  }

  /** Bounded subgraph (full or supernode form). */
  async graphSubgraph(
    options: SubgraphOptions = {},
  ): Promise<SubgraphResponse> {
    return graphSubgraph(this.boundRequest(), options);
  }

  /** Community assignments plus derived summaries. */
  async graphCommunities(
    options: CommunitiesOptions = {},
  ): Promise<CommunitiesResponse> {
    return graphCommunities(this.boundRequest(), options);
  }

  /** PageRank-ranked nodes with scores and provenance. */
  async graphImportance(
    options: ImportanceOptions = {},
  ): Promise<ImportanceResponse> {
    return graphImportance(this.boundRequest(), options);
  }

  /** Add/remove a frontmatter relationship (write scope). */
  async editRelationship(
    sourceId: string,
    verb: string,
    targetId: string,
    action: "add" | "remove" = "add",
  ): Promise<RelationshipEditResult> {
    return editRelationship(this.boundRequest(), sourceId, verb, targetId,
      action);
  }

  /** Propose promoting a surfaced inferred edge (promote-propose). */
  async proposeGraphEdge(
    edgeId: string,
    reason = "",
  ): Promise<GraphApproval> {
    return proposeGraphEdge(this.boundRequest(), edgeId, reason);
  }

  /** List graph-edge promotion approvals. */
  async listGraphApprovals(
    status?: string,
  ): Promise<GraphApprovalsResponse> {
    return listGraphApprovals(this.boundRequest(), status);
  }

  /** Approve/reject a graph-edge proposal (human + promote). */
  async decideGraphApproval(
    approvalId: string,
    approve = true,
    reason = "",
  ): Promise<GraphApproval> {
    return decideGraphApproval(this.boundRequest(), approvalId, approve,
      reason);
  }

  /** Approve a graph-edge proposal (human + promote). */
  async approveGraphEdge(
    approvalId: string,
    reason = "",
  ): Promise<GraphApproval> {
    return approveGraphEdge(this.boundRequest(), approvalId, reason);
  }

  /** Reject a graph-edge proposal (human + promote). */
  async rejectGraphEdge(
    approvalId: string,
    reason = "",
  ): Promise<GraphApproval> {
    return rejectGraphEdge(this.boundRequest(), approvalId, reason);
  }

  // -- webhooks ---------------------------------------------------

  /** The server's webhook event catalogue. */
  async webhookEventTypes(): Promise<WebhookEventTypesResponse> {
    return webhookEventTypes(this.boundRequest());
  }

  /** Create a webhook subscription (human principals; secret shown once). */
  async createWebhook(
    url: string,
    events: string[],
    options: CreateWebhookOptions = {},
  ): Promise<WebhookSubscription> {
    return createWebhook(this.boundRequest(), url, events, options);
  }

  /** List webhook subscriptions visible to the caller. */
  async listWebhooks(
    options: ListWebhooksOptions = {},
  ): Promise<WebhookSubscription[]> {
    return listWebhooks(this.boundRequest(), options);
  }

  /** Fetch one webhook subscription. */
  async getWebhook(subscriptionId: string): Promise<WebhookSubscription> {
    return getWebhook(this.boundRequest(), subscriptionId);
  }

  /** Update a webhook subscription. */
  async updateWebhook(
    subscriptionId: string,
    options: UpdateWebhookOptions,
  ): Promise<WebhookSubscription> {
    return updateWebhook(this.boundRequest(), subscriptionId, options);
  }

  /** Delete a webhook subscription. */
  async deleteWebhook(
    subscriptionId: string,
  ): Promise<{ id: string; deleted: boolean }> {
    return deleteWebhook(this.boundRequest(), subscriptionId);
  }

  /** Rotate a webhook signing secret (new secret shown once). */
  async rotateWebhookSecret(
    subscriptionId: string,
    graceSeconds = 86400,
  ): Promise<WebhookSubscription> {
    return rotateWebhookSecret(this.boundRequest(), subscriptionId,
      graceSeconds);
  }

  /** One page of a subscription's delivery log. */
  async listWebhookDeliveries(
    subscriptionId: string,
    options: ListDeliveriesOptions = {},
  ): Promise<WebhookDeliveriesPage> {
    return listWebhookDeliveries(this.boundRequest(), subscriptionId,
      options);
  }

  /** Redeliver a dead/delivered webhook event. */
  async redeliverWebhook(
    subscriptionId: string,
    deliveryId: string,
  ): Promise<Record<string, unknown>> {
    return redeliverWebhook(this.boundRequest(), subscriptionId, deliveryId);
  }

  private boundRequest() {
    return (method: string, path: string, options?: RequestOptions) =>
      this.request(method, path, options);
  }

  /** Verify vault integrity (index vs ledger, checksums, audit chain). */
  async verify(projectId?: string): Promise<VerifyResult> {
    return (await this.request("POST", "/v1/verify", {
      body: projectId ? { project_id: projectId } : {},
    })) as VerifyResult;
  }

  /** Server health and index lag. */
  async health(): Promise<HealthResult> {
    return (await this.request("GET", "/v1/health")) as HealthResult;
  }

  // -- agent identity and key lifecycle -------------------------
  // Administrative calls: they throw typed errors and never spool.
  // Registration is human-only; the server enforces authorisation for
  // the rest. Scopes are drawn from read, write, promote-propose and
  // promote (promote is human-only).

  /** Register an agent or human principal (human principals only). */
  async registerAgent(options: RegisterAgentOptions): Promise<AgentEntry> {
    const body = compactBody([
      ["agent_id", options.agentId],
      ["kind", options.kind ?? "agent"],
      ["display_name", options.displayName],
      ["owner", options.owner],
      ["model", options.model],
      ["provider", options.provider],
      ["capabilities", options.capabilities],
      ["scopes", options.scopes],
      ["project_scopes", options.projectScopes],
    ]);
    return (await this.request("POST", "/v1/agents", {
      body,
    })) as AgentEntry;
  }

  /** List registered principals. */
  async listAgents(): Promise<AgentListResponse> {
    return (await this.request("GET", "/v1/agents")) as AgentListResponse;
  }

  /** Fetch one registry entry by id. */
  async getAgent(agentId: string): Promise<AgentEntry> {
    return (await this.request(
      "GET",
      `/v1/agents/${encodeURIComponent(agentId)}`,
    )) as AgentEntry;
  }

  /**
   * Patch a registry entry (`status` is `active` or `disabled`). Only
   * the fields given are sent; pass `scopes: []` to clear a scope list.
   */
  async updateAgent(
    agentId: string,
    options: UpdateAgentOptions,
  ): Promise<AgentEntry> {
    const body = compactBody([
      ["status", options.status],
      ["scopes", options.scopes],
      ["project_scopes", options.projectScopes],
      ["display_name", options.displayName],
      ["capabilities", options.capabilities],
    ]);
    if (Object.keys(body).length === 0) {
      throw new TypeError(
        "updateAgent requires at least one field to update",
      );
    }
    return (await this.request(
      "PATCH",
      `/v1/agents/${encodeURIComponent(agentId)}`,
      { body },
    )) as AgentEntry;
  }

  /**
   * Issue an API key for an agent. The returned `api_key` secret is
   * shown only here — store it immediately.
   */
  async issueKey(
    agentId: string,
    options: IssueKeyOptions,
  ): Promise<IssuedKey> {
    const body = compactBody([
      ["scopes", [...options.scopes]],
      ["projects", options.projects ? [...options.projects] : undefined],
      ["project_scopes", options.projectScopes],
      ["label", options.label],
    ]);
    return (await this.request(
      "POST",
      `/v1/agents/${encodeURIComponent(agentId)}/keys`,
      { body },
    )) as IssuedKey;
  }

  /** List key metadata for an agent (never key secrets). */
  async listKeys(agentId: string): Promise<KeyListResponse> {
    return (await this.request(
      "GET",
      `/v1/agents/${encodeURIComponent(agentId)}/keys`,
    )) as KeyListResponse;
  }

  /**
   * Rotate a key: returns the replacement key. `graceSeconds` keeps the
   * old key valid briefly so running agents can pick up the new secret.
   */
  async rotateKey(
    agentId: string,
    keyId: string,
    options: RotateKeyOptions = {},
  ): Promise<IssuedKey> {
    const body = compactBody([["grace_seconds", options.graceSeconds]]);
    return (await this.request(
      "POST",
      `/v1/agents/${encodeURIComponent(agentId)}/keys/` +
        `${encodeURIComponent(keyId)}/rotate`,
      { body },
    )) as IssuedKey;
  }

  /** Revoke a key immediately. */
  async revokeKey(
    agentId: string,
    keyId: string,
  ): Promise<RevokeKeyResult> {
    return (await this.request(
      "DELETE",
      `/v1/agents/${encodeURIComponent(agentId)}/keys/` +
        `${encodeURIComponent(keyId)}`,
    )) as RevokeKeyResult;
  }

  // -- server sessions ---------------------------------------------------------

  /**
   * Open a server-issued session for a project, optionally recording
   * the briefing manifest it starts from.
   */
  async createSession(
    projectId: string,
    options: CreateSessionOptions = {},
  ): Promise<SessionRecord> {
    const body: Record<string, unknown> = { project_id: projectId };
    if (options.briefingManifestSha256 !== undefined) {
      body.briefing_manifest_sha256 = options.briefingManifestSha256;
    }
    return (await this.request("POST", "/v1/sessions", {
      body,
    })) as SessionRecord;
  }

  /** Fetch a server session by id. */
  async getSession(sessionId: string): Promise<SessionRecord> {
    return (await this.request(
      "GET",
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
    )) as SessionRecord;
  }

  /** End a server session; returns it with `ended_at` set. */
  async endSession(sessionId: string): Promise<SessionRecord> {
    return (await this.request(
      "POST",
      `/v1/sessions/${encodeURIComponent(sessionId)}/end`,
      { body: {} },
    )) as SessionRecord;
  }

  /**
   * Replace the stored OAuth tokens. The new access token takes
   * precedence over `tokenProvider` until the next refresh.
   */
  updateTokens(accessToken: string, refreshToken?: string): void {
    this.accessToken = accessToken;
    this.refreshedToken = accessToken;
    if (refreshToken !== undefined) this.refreshTokenValue = refreshToken;
  }

  // -- spool -------------------------------------------------------------------

  /** Number of writes waiting in the offline spool. */
  pendingSpoolCount(): number {
    return this.spool ? this.spool.pendingCount() : 0;
  }

  /**
   * Replay spooled writes in order. Successes are acked; a retryable
   * failure (network, 429 or 5xx) stops the flush leaving the rest
   * queued; a permanently rejected entry (other 4xx) is
   * dead-lettered and replay continues. The spool is compacted once
   * drained (or after 20 acks), mirroring the Python SDK.
   */
  async flushSpool(options: FlushSpoolOptions = {}): Promise<FlushResult> {
    const summary: FlushResult = {
      replayed: 0,
      dead_lettered: 0,
      remaining: 0,
      results: [],
      corrections: [],
      superseding_handovers: [],
      adopted_sessions: [],
    };
    if (!this.spool) return summary;
    const supersede = options.supersedeCorrections ?? this.supersedeCorrections;
    const pending = this.spool.pending();
    let acked = 0;
    let stopped = false;
    const correctionsBySession = new Map<
      string,
      { correctionIds: string[]; records: ReturnType<typeof replayRecordInfo>[] }
    >();
    const handoverSessions = new Set<string>();
    for (const entry of pending) {
      const payload = entry.payload;
      let sessionId =
        typeof payload.session_id === "string" ? payload.session_id: undefined;
      if (entry.kind === "remember_global") {
        const event = (payload.event ?? {}) as Record<string, unknown>;
        sessionId =
          typeof event.session_id === "string" ? event.session_id: undefined;
      }
      const base: FlushEntryResult = {
        spool_id: entry.spool_id,
        kind: entry.kind,
        status: "pending",
        ...(sessionId ? { session_id: sessionId } : {}),
      };
      if (stopped) {
        summary.results.push(base);
        continue;
      }
      let response: Record<string, unknown>;
      try {
        response = await this.replay(entry);
      } catch (error) {
        if (!(error instanceof TymelineError)) throw error;
        if (
          error instanceof TymelineNetworkError ||
          this.retryableStatus(error.status)
        ) {
          summary.results.push({ ...base, error: error.toDict() });
          stopped = true;
          continue;
        }
        this.spool.deadLetter(
          entry,
          error.toDict() as unknown as Record<string, unknown>,
        );
        acked += 1;
        summary.dead_lettered += 1;
        summary.results.push({
          ...base,
          status: "dead",
          error: error.toDict(),
        });
        continue;
      }
      const resultId = this.resultId(entry.kind, response);
      this.spool.ack(entry.spool_id, resultId);
      acked += 1;
      summary.replayed += 1;
      const result: FlushEntryResult = {
        ...base,
        status: "replayed",
        ...(resultId ? { tymeline_id: resultId } : {}),
      };
      if (response.boundary_deduped === true) {
        result.boundary_deduped = true;
        result.canonical_tymeline_id = String(response.tymeline_id ?? "");
      }
      if (response.boundary_adopted === true) {
        result.boundary_adopted = true;
        result.canonical_tymeline_id = String(response.tymeline_id ?? "");
        const title = String(payload.title ?? "");
        summary.adopted_sessions.push({
          session_id: sessionId,
          boundary:
            title === "Session started"
              ? "start"
              : title === "Session ended"
                ? "end"
                : null,
          tymeline_id: String(response.tymeline_id ?? ""),
        });
      }
      if (typeof response.correction_id === "string" && sessionId) {
        result.correction_id = response.correction_id;
        const info = correctionsBySession.get(sessionId) ?? {
          correctionIds: [],
          records: [],
        };
        info.correctionIds.push(response.correction_id);
        const record = replayRecordInfo(entry.kind, payload, response);
        if (record) info.records.push(record);
        correctionsBySession.set(sessionId, info);
      } else if (sessionId && correctionsBySession.has(sessionId)) {
        const record = replayRecordInfo(entry.kind, payload, response);
        if (record) correctionsBySession.get(sessionId)?.records.push(record);
      }
      if (entry.kind === "handover" && sessionId) {
        handoverSessions.add(sessionId);
      }
      summary.results.push(result);
    }
    if (supersede && correctionsBySession.size > 0 && !stopped) {
      await this.supersedeCorrectionsAfterReplay(
        summary,
        correctionsBySession,
        handoverSessions,
      );
    }
    summary.remaining = this.spool.pendingCount();
    if (acked > 0 && (summary.remaining === 0 || acked >= 20)) {
      this.spool.compact();
    }
    return summary;
  }

  /**
   * After replay: for each session whose late writes produced a
   * handover correction, record the full handover superseding the
   * partial (unless a structured handover already replayed).
   */
  private async supersedeCorrectionsAfterReplay(
    summary: FlushResult,
    correctionsBySession: Map<
      string,
      { correctionIds: string[]; records: ReturnType<typeof replayRecordInfo>[] }
    >,
    handoverSessions: Set<string>,
  ): Promise<void> {
    for (const [sessionId, info] of correctionsBySession) {
      if (handoverSessions.has(sessionId)) continue;
      const entry: FlushResult["corrections"][number] = {
        session_id: sessionId,
        correction_ids: info.correctionIds,
      };
      let current: HandoverResult;
      try {
        current = await this.getSessionHandover(sessionId);
      } catch (error) {
        if (error instanceof TymelineError) entry.error = error.toDict();
        summary.corrections.push(entry);
        continue;
      }
      if (!current.partial) {
        summary.corrections.push(entry);
        continue;
      }
      const records = info.records.filter(
        (r): r is NonNullable<typeof r> => r !== null,
      );
      const payload = mergeSupersedePayload(
        current,
        records,
        info.correctionIds,
      );
      try {
        const result = await this.postStructuredHandover(sessionId, payload);
        entry.superseding_handover_id = result.handover_id;
        entry.supersedes = result.supersedes ?? [];
        summary.corrections.push(entry);
        summary.superseding_handovers.push({
          session_id: sessionId,
          handover_id: result.handover_id,
          supersedes: result.supersedes ?? [],
          correction_ids: info.correctionIds,
        });
        for (const item of summary.results) {
          if (item.session_id === sessionId && item.correction_id) {
            item.superseding_handover_id = result.handover_id;
          }
        }
      } catch (error) {
        if (error instanceof TymelineError) entry.error = error.toDict();
        summary.corrections.push(entry);
      }
    }
  }

  // -- sessions ------------------------------------------------------------------

  /** Create a capture session for a project (not yet started). */
  session(projectId: string, options: SessionOptions = {}): Session {
    return new Session(this, projectId, options);
  }

  // -- internals -------------------------------------------------------------------

  private newIdempotencyKey(): string {
    return `${this.agentId}:${randomUUID()}`;
  }

  private assertNotExcluded(text: string, field: string): void {
    for (const pattern of this.excludePatterns) {
      if (pattern.test(text)) {
        throw new CaptureFiltered(
          `${field} excluded by capture filter`,
        );
      }
    }
  }

  /** Exclusion-check then redact a reason string. */
  private prepareReason(reason: string): string {
    const text = reason === undefined || reason === null ? "" : String(reason);
    this.assertNotExcluded(text, "reason");
    return redactSecrets(text);
  }

  /**
   * Spool a failed write, or re-raise the original error when
   * spooling is disabled, the failure is not spoolable, or the spool
   * itself fails (mirrors the Python SDK's `_spool_write`).
   */
  private spoolWrite(
    kind: "event" | "promotion" | "handover" | "remember_global",
    payload: Record<string, unknown>,
    idempotencyKey: string,
    error: unknown,
  ): SpooledResult {
    if (!this.spool || !this.spoolable(error)) throw error;
    let entry: SpoolEntry;
    try {
      entry = this.spool.append(kind, payload, idempotencyKey);
    } catch {
      throw error;
    }
    return {
      spooled: true,
      spool_id: entry.spool_id,
      idempotency_key: idempotencyKey,
    };
  }

  private buildEvent(
    options: RememberOptions,
    idempotencyKey: string | undefined,
  ): { body: Record<string, unknown>; idempotencyKey: string } {
    const title = options.title || "Timeline event";
    this.assertNotExcluded(title, "title");
    const sections: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.sections ?? {})) {
      const text = value === undefined || value === null ? "" : String(value);
      this.assertNotExcluded(text, `section ${name}`);
      sections[name] = redactSecrets(text);
    }
    const body: Record<string, unknown> = {
      project_id: options.projectId,
      agent_id: this.agentId,
      title: redactSecrets(title),
      sections,
      session_id: options.sessionId ?? null,
      type: options.type,
      status: options.status ?? "completed",
      sensitivity: options.sensitivity ?? "normal",
      relationships: options.relationships ?? {},
      tags: (options.tags ?? []).map((tag) => redactSecrets(String(tag))),
      timestamp: options.timestamp ?? null,
    };
    return {
      body,
      idempotencyKey: idempotencyKey ?? this.newIdempotencyKey(),
    };
  }

  private prepareEvent(
    options: RememberOptions,
  ):
    | { body: Record<string, unknown>; idempotencyKey: string }
    | FilteredResult {
    try {
      return this.buildEvent(options, options.idempotencyKey);
    } catch (error) {
      if (error instanceof CaptureFiltered) return { filtered: true };
      throw error;
    }
  }

  private async postEvent(
    body: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<Ack> {
    return (await this.request("POST", "/v1/events", {
      body,
      idempotencyKey,
    })) as Ack;
  }

  private async writeEvent(
    body: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<WriteResult> {
    try {
      return await this.postEvent(body, idempotencyKey);
    } catch (error) {
      return this.spoolWrite("event", body, idempotencyKey, error);
    }
  }

  private spoolable(error: unknown): boolean {
    if (error instanceof TymelineNetworkError) return true;
    return (
      error instanceof TymelineError &&
      (error.status === 429 || error.status === 503)
    );
  }

  private retryableStatus(status: number): boolean {
    return status === 429 || status >= 500;
  }

  /** Replay one spool entry directly (no re-spooling). */
  private async replay(
    entry: SpoolEntry,
  ): Promise<Record<string, unknown>> {
    const payload = entry.payload;
    switch (entry.kind) {
      case "event": {
        return (await this.postEvent(
          payload,
          entry.idempotency_key,
        )) as unknown as Record<string, unknown>;
      }
      case "promotion": {
        return (await this.request("POST", "/v1/promotions", {
          body: payload,
        })) as Record<string, unknown>;
      }
      case "handover": {
        return this.replayHandover(entry);
      }
      case "remember_global": {
        const eventBody = payload.event as Record<string, unknown>;
        const promotion = (payload.promotion ?? {}) as {
          target_file?: string;
          reason?: string;
        };
        const eventKey =
          typeof payload.idempotency_key === "string"
            ? payload.idempotency_key
            : entry.idempotency_key;
        const ack = await this.postEvent(eventBody, eventKey);
        const proposal = (await this.request("POST", "/v1/promotions", {
          body: {
            source_ids: [ack.tymeline_id],
            target_file: promotion.target_file ?? GLOBAL_MEMORY_FILE,
            reason: promotion.reason ?? "",
          },
        })) as Record<string, unknown>;
        return { event: ack, promotion: proposal };
      }
      default:
        throw new TymelineError(`unknown spool kind: ${entry.kind}`, {
          code: "unknown_spool_kind",
        });
    }
  }

  /**
   * Replay a handover entry: structured entries resolve spool
   * references, post to the session endpoint (legacy fallback when
   * the session is unknown), and repair a 422 by pruning unknown ids
   * once.
   */
  private async replayHandover(
    entry: SpoolEntry,
  ): Promise<Record<string, unknown>> {
    const payload = entry.payload;
    const sessionId = String(payload.session_id ?? "");
    const projectId =
      typeof payload.project_id === "string" ? payload.project_id: undefined;
    const structured = payload.structured as
      | Record<string, unknown>
      | undefined;
    if (!structured) {
      return (await this.request(
        "POST",
        `/v1/projects/${encodeURIComponent(projectId ?? "")}/handover`,
        { body: { session_id: payload.session_id ?? null } },
      )) as Record<string, unknown>;
    }
    const { resolved } = resolveHandoverRefs(
      structured,
      this.spool ? this.spool.ackedResults() : new Map(),
    );
    delete resolved.session_id;
    const legacy = async (
      body: Record<string, unknown>,
    ): Promise<Record<string, unknown>> =>
      (await this.request(
        "POST",
        `/v1/projects/${encodeURIComponent(projectId ?? "")}/handover`,
        { body: { session_id: sessionId, ...body } },
      )) as Record<string, unknown>;
    try {
      return (await this.postStructuredHandover(
        sessionId,
        resolved,
      )) as unknown as Record<string, unknown>;
    } catch (error) {
      if (error instanceof TymelineNotFoundError && projectId) {
        return legacy(resolved);
      }
      if (
        error instanceof TymelineHandoverValidationError &&
        error.unknownIds.length > 0
      ) {
        const pruned = pruneUnknownIds(resolved, error.unknownIds);
        try {
          return (await this.postStructuredHandover(
            sessionId,
            pruned,
          )) as unknown as Record<string, unknown>;
        } catch (retryError) {
          if (retryError instanceof TymelineNotFoundError && projectId) {
            return legacy(pruned);
          }
          throw retryError;
        }
      }
      throw error;
    }
  }

  private resultId(
    kind: string,
    response: Record<string, unknown>,
  ): string | undefined {
    if (kind === "remember_global") {
      const event = (response.event ?? {}) as Record<string, unknown>;
      return typeof event.tymeline_id === "string"
        ? event.tymeline_id
        : undefined;
    }
    if (kind === "handover") {
      if (typeof response.handover_id === "string")
        return response.handover_id;
      const handoverEvent = (response.handover_event ?? {}) as Record<
        string,
        unknown
      >;
      return typeof handoverEvent.tymeline_id === "string"
        ? handoverEvent.tymeline_id
        : undefined;
    }
    if (typeof response.tymeline_id === "string")
      return response.tymeline_id;
    if (typeof response.id === "string") return response.id;
    return undefined;
  }

  // -- authentication ----------------------------------------------------------

  private async resolveToken(): Promise<string | undefined> {
    if (this.refreshedToken) return this.refreshedToken;
    if (this.tokenProvider) return this.tokenProvider();
    return this.accessToken;
  }

  private async applyRefresh(
    result: string | TokenResponse | void,
  ): Promise<boolean> {
    let access: string | undefined;
    let refresh: string | undefined;
    if (typeof result === "string" && result) {
      access = result;
    } else if (result && typeof result === "object") {
      if (typeof result.access_token === "string" && result.access_token)
        access = result.access_token;
      if (typeof result.refresh_token === "string" && result.refresh_token)
        refresh = result.refresh_token;
    }
    if (access) {
      this.accessToken = access;
      this.refreshedToken = access;
    }
    if (refresh) this.refreshTokenValue = refresh;
    if (result && typeof result === "object" && this.onTokenRefresh) {
      await this.onTokenRefresh(result);
    }
    // A retry is worthwhile when a new token arrived, or when a
    // provider may now return one (refresher updated its store).
    return access !== undefined || this.tokenProvider !== undefined;
  }

  /** Attempt one token refresh; false when unavailable or it fails. */
  private async tryRefresh(): Promise<boolean> {
    let result: string | TokenResponse | void;
    try {
      if (this.tokenRefresher) {
        result = await this.tokenRefresher();
      } else if (this.oauthClientId && this.refreshTokenValue) {
        result = await refreshTokens(this.baseUrl, {
          refreshToken: this.refreshTokenValue,
          clientId: this.oauthClientId,
          fetchFn: this.fetchFn,
          timeoutMs: this.timeoutMs,
        });
      } else {
        return false;
      }
    } catch {
      return false;
    }
    return this.applyRefresh(result);
  }

  private async authHeaders(
    options: RequestOptions,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    };
    if (this.apiKey !== undefined) {
      headers["X-API-Key"] = this.apiKey;
    } else {
      const token = await this.resolveToken();
      if (!token) {
        throw new TymelineAuthError(
          "no access token available (tokenProvider returned an empty value)",
          { status: 401, code: "missing_token" },
        );
      }
      headers.Authorization = `Bearer ${token}`;
    }
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (!(name in headers)) headers[name] = value;
    }
    return headers;
  }

  private async request(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<unknown> {
    try {
      return await this.requestWithRetries(method, path, options);
    } catch (error) {
      if (error instanceof TymelineAuthError && (await this.tryRefresh())) {
        return this.requestWithRetries(method, path, options);
      }
      throw error;
    }
  }

  private async requestWithRetries(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const url = this.buildUrl(path, options.query);
    let lastError: TymelineError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await this.attempt(method, url, options);
      } catch (error) {
        const typed =
          error instanceof TymelineError
            ? error
            : new TymelineNetworkError(
                error instanceof Error ? error.message: String(error),
                { cause: error },
              );
        lastError = typed;
        if (!this.retryable(typed) || attempt >= this.maxRetries) {
          throw typed;
        }
        await sleep(this.retryDelayMs(attempt, typed));
      }
    }
    throw lastError ?? new TymelineNetworkError("request failed");
  }

  private retryable(error: TymelineError): boolean {
    if (error instanceof TymelineNetworkError) return true;
    return error.status === 429 || error.status >= 500;
  }

  private retryDelayMs(attempt: number, error: TymelineError): number {
    // Mirrors the Python SDK: exponential backoff plus uniform jitter,
    // raised to any server hint (Retry-After first, then
    // RateLimit-Reset), clamped to [0, 5s].
    let delay =
      BACKOFF_BASE_MS * 2 ** attempt + Math.random() * BACKOFF_BASE_MS;
    let hinted: number | undefined;
    if (error.retryAfterMs !== undefined) {
      hinted = error.retryAfterMs;
    } else if (error.reset !== undefined) {
      hinted = error.reset * 1000 - Date.now();
    }
    if (hinted !== undefined) delay = Math.max(delay, hinted);
    return Math.max(0, Math.min(BACKOFF_CAP_MS, delay));
  }

  private buildUrl(
    path: string,
    query?: Record<string, QueryValue>,
  ): string {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private async attempt(
    method: string,
    url: string,
    options: RequestOptions,
  ): Promise<unknown> {
    const headers = await this.authHeaders(options);
    const body =
      options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new TymelineNetworkError(
            `request timed out after ${this.timeoutMs}ms`,
          ),
        );
      }, this.timeoutMs);
    });
    let response: FetchResponseLike;
    try {
      const fetchFn = this.fetchFn;
      response = await Promise.race([
        fetchFn(url, {
          method,
          headers,
          body,
          signal: controller.signal,
        }),
        timeout,
      ]);
    } catch (error) {
      if (error instanceof TymelineNetworkError) throw error;
      const name = error instanceof Error ? error.name: "";
      const message =
        name === "AbortError"
          ? `request timed out after ${this.timeoutMs}ms`
          : error instanceof Error
            ? error.message
            : String(error);
      throw new TymelineNetworkError(message, { cause: error });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const { parsed, rawText, isJson } = await readResponseBody(response);
    if (response.status >= 200 && response.status < 300) {
      // Mirror the Python SDK: JSON objects pass through untouched,
      // other JSON wraps as {result}, non-JSON as {raw_text}.
      if (!rawText && !isJson) return {};
      if (isJson) return isPlainObject(parsed) ? parsed: { result: parsed };
      return { raw_text: rawText };
    }
    const errorBody = isPlainObject(parsed)
      ? parsed
      : rawText
        ? { message: rawText.trim().slice(0, 300) }
        : {};
    throw errorFromHttp(response.status, errorBody, response.headers);
  }
}
