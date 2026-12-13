/**
 * Automatic capture sessions with continuity.
 *
 * A session emits Timeline events as work happens — completed actions,
 * decisions, task state changes and a structured handover — without
 * manual event calls. This mirrors the Python SDK's session hooks.
 *
 * ```ts
 * const session = client.session("MyProject");
 * await session.start();
 * await session.actionCompleted("Shipped the fix", { Action: "..." });
 * await session.end();
 * ```
 *
 * Continuity protocol:
 *
 * - `start()` fetches the briefing first (unless `fetchBriefing:
 *   false`) and passes its manifest hash to `POST /v1/sessions`; the
 *   briefing also populates the resume view (`resumeInfo`,
 *   `inheritedOutstanding`, `partialWarning`).
 * - Server boundaries are canonical: a session that adopted a
 *   server-issued id emits no boundary events of its own, so exactly
 *   one start/end pair exists per session.
 * - A heartbeat timer (`setInterval`, unref'd so it never keeps the
 *   process alive) refreshes `last_seen` every `heartbeatIntervalMs`
 *   (default 60000; 0 disables). Failures land on `heartbeatErrors`,
 *   never thrown.
 * - Work is tracked as it happens and `end()` records the structured
 *   handover (`handoverOnExit`, default true). A validation failure
 *   falls back to a plain session end with the typed error kept on
 *   `handoverError` — surfaced, never silently lost.
 * - Offline (local-id) sessions keep emitting boundary events and
 *   spool in order; `flushSpool()` adopts canonical boundary ids and
 *   exposes any correction-superseding handover.
 *
 * Sessions implement `Symbol.asyncDispose`, so `await using` ends the
 * session and records the handover.
 */

import { randomUUID } from "node:crypto";

import type { TymelineClient } from "./client.js";
import {
  HandoverTracker,
  buildResumeInfo,
  prepareNoteText,
} from "./continuity.js";
import { CaptureFiltered, TymelineError } from "./errors.js";
import type {
  Briefing,
  FlushResult,
  HandoverPayload,
  HandoverResult,
  InProgressEntry,
  RecordEventOptions,
  RememberGlobalOptions,
  RememberGlobalResult,
  ResumeInfo,
  Sections,
  SessionRecord,
  SpooledResult,
  WriteResult,
} from "./types.js";

export interface SessionOptions {
  /** Heartbeat interval in ms (0 disables). Default: client's 60000. */
  heartbeatIntervalMs?: number;
  /** Record the structured handover on end. Default true. */
  handoverOnExit?: boolean;
  /** Fetch the briefing at start. Default true. */
  fetchBriefing?: boolean;
  /** Preload the resume view at start. Default false. */
  resume?: boolean;
  /** Supersede partials when replay lands corrections. Default true. */
  supersedeCorrections?: boolean;
  /** Next-agent instructions for the exit handover. */
  nextAgentInstructions?: string;
}

export interface SessionEndResult {
  /** The SDK session-end event (null for server-issued sessions,
   * whose end boundary is canonical and server-written). */
  event: WriteResult | null;
  handover: HandoverResult | SpooledResult | null;
  /** The ended server session record, or null for local sessions. */
  serverSession: SessionRecord | null;
  /** The handover failure that triggered the plain-end fallback. */
  handoverError: TymelineError | null;
}

export interface ActionOptions extends RecordEventOptions {
  /** Outstanding work to carry into the session handover. */
  outstanding?: string;
}

export interface TaskStateOptions extends ActionOptions {
  status: string;
}

export class Session {
  readonly projectId: string;
  /** Spool receipts for writes that could not be delivered live. */
  readonly spooled: SpooledResult[] = [];
  /** The server session record, once issued (null for local sessions). */
  serverSession: SessionRecord | null = null;
  /** A failed server-session end call, when one occurred. */
  endSessionError: TymelineError | null = null;
  /** A failed structured handover (the plain-end fallback ran). */
  handoverError: TymelineError | null = null;
  /** The structured handover recorded on end, when one was. */
  handoverResult: HandoverResult | SpooledResult | null = null;
  /** The briefing fetched at start. */
  briefing: Briefing | null = null;
  briefingError: TymelineError | null = null;
  briefingManifestSha256: string | undefined = undefined;
  /** The continuity resume view from the start briefing. */
  resumeInfo: ResumeInfo | null = null;
  /** Outstanding work inherited from the previous handover. */
  inheritedOutstanding: string[] = [];
  /** True when inherited outstanding work is server-derived (partial). */
  outstandingInferred = false;
  /** True when the previous handover is a partial (orphan) handover. */
  partialWarning = false;
  inheritedNextAgentInstructions = "";
  /** Heartbeat failures, recorded rather than thrown. */
  readonly heartbeatErrors: TymelineError[] = [];
  heartbeatCount = 0;
  /** Handover correction ids seen on write acks. */
  readonly corrections: string[] = [];
  /** Canonical boundary ids adopted at replay: {start?, end?}. */
  readonly canonicalBoundaries: { start?: string; end?: string } = {};
  /** The superseding handover recorded by `flushSpool`, when one was. */
  supersedingHandover: FlushResult["superseding_handovers"][number] | null =
    null;
  filteredNotes = 0;

  private _sessionId: string;
  private _serverIssued = false;
  private readonly client: TymelineClient;
  private readonly options: Required<
    Pick<
      SessionOptions,
      "handoverOnExit" | "fetchBriefing" | "resume" | "supersedeCorrections"
    >
  > & { heartbeatIntervalMs: number };
  private readonly tracker = new HandoverTracker();
  private nextInstructionsOverride: string | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private startResult: WriteResult | null | undefined;
  private endResult: SessionEndResult | undefined;

  constructor(
    client: TymelineClient,
    projectId: string,
    options: SessionOptions = {},
  ) {
    this.client = client;
    this.projectId = projectId;
    this.options = {
      heartbeatIntervalMs:
        options.heartbeatIntervalMs ?? client.heartbeatIntervalMs,
      handoverOnExit: options.handoverOnExit ?? true,
      fetchBriefing: options.fetchBriefing ?? true,
      resume: options.resume ?? false,
      supersedeCorrections: options.supersedeCorrections ?? true,
    };
    this.nextInstructionsOverride = options.nextAgentInstructions;
    this._sessionId = `SES-${randomUUID()
      .replace(/-/g, "")
      .slice(0, 20)
      .toUpperCase()}`;
  }

  /**
   * The session id hook events carry: locally generated until
   * `start()` adopts a server-issued id.
   */
  get sessionId(): string {
    return this._sessionId;
  }

  /** True when the server issued this session's id. */
  get serverIssued(): boolean {
    return this._serverIssued;
  }

  get completedIds(): string[] {
    return [...this.tracker.completed];
  }

  get decisionIds(): string[] {
    return [...this.tracker.decisions];
  }

  get inProgress(): InProgressEntry[] {
    return [...this.tracker.inProgress.entries()].map(([taskId, status]) => ({
      taskId,
      status,
    }));
  }

  get blockers(): string[] {
    return [...this.tracker.blockers];
  }

  /** Outstanding work noted during *this* session. */
  get outstandingItems(): string[] {
    return [...this.tracker.outstanding];
  }

  get lastHeartbeatError(): TymelineError | null {
    return this.heartbeatErrors.at(-1) ?? null;
  }

  private track<T>(result: T): T {
    if (result !== null && typeof result === "object") {
      const record = result as { spooled?: unknown; correction_id?: unknown };
      if (record.spooled === true) {
        this.spooled.push(result as unknown as SpooledResult);
      }
      if (typeof record.correction_id === "string") {
        this.corrections.push(record.correction_id);
      }
    }
    return result;
  }

  private trackWrite(
    result: WriteResult,
    type: string,
    status: string,
    sections: Sections,
    outstanding?: string,
  ): WriteResult {
    this.track(result);
    this.tracker.trackWrite(result as unknown as Record<string, unknown>, {
      type,
      status,
      sections,
      outstanding,
    });
    return result;
  }

  private applyResumeInfo(info: ResumeInfo): ResumeInfo {
    this.resumeInfo = info;
    this.inheritedOutstanding = [...info.outstanding];
    this.outstandingInferred = info.outstandingInferred;
    this.partialWarning = info.partialWarning;
    this.inheritedNextAgentInstructions = info.nextAgentInstructions;
    return info;
  }

  private async fetchBriefing(): Promise<void> {
    try {
      this.briefing = await this.client.getBriefing(this.projectId);
    } catch (error) {
      if (error instanceof TymelineError) {
        this.briefingError = error;
        return;
      }
      throw error;
    }
    const info = buildResumeInfo(this.briefing);
    this.briefingManifestSha256 = info.briefingManifestSha256;
    this.applyResumeInfo(info);
  }

  /** Adopt a server-issued session id when the server offers one. */
  private async openServerSession(): Promise<void> {
    let record: SessionRecord;
    try {
      record = await this.client.createSession(this.projectId, {
        briefingManifestSha256: this.briefingManifestSha256,
      });
    } catch (error) {
      if (error instanceof TymelineError) return; // local fallback
      throw error;
    }
    if (record && typeof record.session_id === "string" && record.session_id) {
      this._sessionId = record.session_id;
      this.serverSession = record;
      this._serverIssued = true;
    }
  }

  private async emitBoundary(
    kind: "start" | "end",
    error?: unknown,
  ): Promise<WriteResult> {
    if (kind === "start") {
      return this.track(
        await this.client.recordEvent(
          this.projectId,
          "Session started",
          {
            Action: "Agent session started.",
            Reason: "Automatic capture: session_start hook.",
            Execution: `Session ${this.sessionId} opened by ${this.client.agentId}.`,
            Outcome: "Session active.",
            Decisions: "None",
            "Outstanding actions": "None",
            "Next agent instructions": "Continue the current task.",
          },
          { status: "started", sessionId: this.sessionId },
        ),
      );
    }
    const failed = error !== undefined && error !== null;
    const outstanding =
      this.tracker.outstanding.length > 0
        ? this.tracker.outstanding.join("; ")
        : "None";
    return this.track(
      await this.client.recordEvent(
        this.projectId,
        "Session ended",
        {
          Action: "Agent session ended; handover recorded.",
          Reason: "Automatic capture: session_end hook.",
          Execution: "Session closed; handover package requested.",
          Outcome: failed ? "Failed with exception." : "Session completed.",
          Decisions: "None",
          "Outstanding actions": outstanding,
          "Next agent instructions": this.nextInstructions(error),
        },
        { status: failed ? "failed" : "completed", sessionId: this.sessionId },
      ),
    );
  }

  // -- heartbeat --------------------------------------------------------------

  private startHeartbeat(): void {
    if (!this._serverIssued || this.options.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      void this.client
        .heartbeat(this.sessionId)
        .then(() => {
          this.heartbeatCount += 1;
        })
        .catch((error: unknown) => {
          // Recorded, never thrown.
          this.heartbeatErrors.push(
            error instanceof TymelineError
              ? error
              : new TymelineError(String(error)),
          );
        });
    }, this.options.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** Send one heartbeat immediately; returns the session record. */
  async heartbeatNow(): Promise<SessionRecord> {
    const record = await this.client.heartbeat(this.sessionId);
    this.heartbeatCount += 1;
    this.serverSession = record;
    return record;
  }

  // -- handover -----------------------------------------------------------------

  private nextInstructions(error?: unknown): string {
    if (this.nextInstructionsOverride) return this.nextInstructionsOverride;
    if (error !== undefined && error !== null) {
      const name = error instanceof Error ? error.name: "Error";
      return (
        `The previous session ended with an exception (${name}); ` +
        "review its records and continue the outstanding work."
      );
    }
    if (this.tracker.outstanding.length > 0) {
      return `Continue outstanding work: ${this.tracker.outstanding.join("; ")}`;
    }
    return "Read PROJECT_STATE.md and continue outstanding actions.";
  }

  /** The structured handover payload tracked so far. */
  handoverPayload(error?: unknown): HandoverPayload {
    if (error !== undefined && error !== null) {
      const name = error instanceof Error ? error.name: "Error";
      HandoverTracker.add(
        this.tracker.blockers,
        `Session ended with exception: ${name}`,
      );
    }
    return this.tracker.payload(this.nextInstructions(error));
  }

  /**
   * Record the structured handover now (explicit form of the
   * clean-exit handover). Throws
   * {@link TymelineHandoverValidationError} on an incomplete payload;
   * network failures spool and return the receipt.
   */
  async handover(
    payload?: HandoverPayload,
  ): Promise<HandoverResult | SpooledResult> {
    const body = payload ?? this.handoverPayload();
    const result = this._serverIssued
      ? await this.client.createStructuredHandover(this.sessionId, body, {
          projectId: this.projectId,
        })
      : await this.client.createHandover(this.projectId, this.sessionId, body);
    this.track(result);
    if (!("spooled" in result && result.spooled)) {
      this.handoverResult = result;
      const session = (result as HandoverResult).session;
      if (session) this.serverSession = session;
    }
    return result;
  }

  private async closeWithHandover(error?: unknown): Promise<void> {
    try {
      const result = await this.handover(this.handoverPayload(error));
      if ("spooled" in result && result.spooled) {
        this.handoverResult = result;
      }
    } catch (handoverError) {
      // Surface the failure and fall back to a plain end.
      this.handoverError =
        handoverError instanceof TymelineError
          ? handoverError
          : new TymelineError(String(handoverError));
      await this.plainEnd();
    }
  }

  private async plainEnd(): Promise<void> {
    if (this._serverIssued) {
      try {
        this.serverSession = await this.client.endSession(this.sessionId);
      } catch (error) {
        if (error instanceof TymelineError) {
          this.endSessionError = error;
          return;
        }
        throw error;
      }
    } else {
      try {
        this.track(
          await this.client.createHandover(this.projectId, this.sessionId),
        );
      } catch (error) {
        if (error instanceof TymelineError) {
          this.endSessionError = error;
          return;
        }
        throw error;
      }
    }
  }

  // -- lifecycle ------------------------------------------------------------------

  /**
   * Fetch the briefing, open the session (server-issued where
   * possible) and start heartbeating. Safe to call more than once.
   * Returns the SDK start event for local sessions, null when the
   * server wrote the canonical start boundary.
   */
  async start(): Promise<WriteResult | null> {
    if (this.startResult !== undefined) return this.startResult;
    if (this.options.fetchBriefing) await this.fetchBriefing();
    await this.openServerSession();
    if (this._serverIssued) {
      this.startHeartbeat();
      this.startResult = null;
    } else {
      this.startResult = await this.emitBoundary("start");
    }
    if (this.options.resume && !this.resumeInfo && this.briefing) {
      this.applyResumeInfo(buildResumeInfo(this.briefing));
    }
    return this.startResult;
  }

  /**
   * End the session: stop heartbeating, record the structured
   * handover (or a plain end), and return the outcome. Pass the error
   * that ended the session, if any, so the handover records it. Safe
   * to call more than once.
   */
  async end(error?: unknown): Promise<SessionEndResult> {
    if (this.endResult) return this.endResult;
    this.stopHeartbeat();
    let event: WriteResult | null = null;
    if (this._serverIssued) {
      if (this.options.handoverOnExit) {
        await this.closeWithHandover(error);
      } else {
        await this.plainEnd();
      }
    } else {
      event = await this.emitBoundary("end", error);
      if (this.options.handoverOnExit) {
        await this.closeWithHandover(error);
      }
    }
    this.endResult = {
      event,
      handover: this.handoverResult,
      serverSession: this.serverSession,
      handoverError: this.handoverError,
    };
    return this.endResult;
  }

  /** `await using` support: disposing ends the session. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.end();
  }

  // -- resume + replay --------------------------------------------------------------

  /** Fetch the resume view and make inherited work available. */
  async resume(): Promise<ResumeInfo> {
    return this.applyResumeInfo(await this.client.resume(this.projectId));
  }

  /**
   * Replay the client's spool and adopt the outcome: canonical
   * boundary ids and any correction-superseding handover for this
   * session are recorded on the session.
   */
  async flushSpool(): Promise<FlushResult> {
    const summary = await this.client.flushSpool({
      supersedeCorrections: this.options.supersedeCorrections,
    });
    for (const adopted of summary.adopted_sessions) {
      if (adopted.session_id === this.sessionId && adopted.boundary) {
        this.canonicalBoundaries[adopted.boundary] = adopted.tymeline_id;
      }
    }
    for (const item of summary.results) {
      if (item.session_id === this.sessionId && item.correction_id) {
        this.corrections.push(item.correction_id);
      }
    }
    for (const superseding of summary.superseding_handovers) {
      if (superseding.session_id === this.sessionId) {
        this.supersedingHandover = superseding;
      }
    }
    return summary;
  }

  // -- hooks ---------------------------------------------------------------------

  /** Record a completed action within the session. */
  async actionCompleted(
    title: string,
    sections: Sections,
    options: ActionOptions = {},
  ): Promise<WriteResult> {
    const { outstanding, ...rest } = options;
    return this.trackWrite(
      await this.client.recordEvent(this.projectId, title, sections, {
        ...rest,
        sessionId: this.sessionId,
      }),
      rest.type ?? "timeline_event",
      rest.status ?? "completed",
      sections,
      outstanding,
    );
  }

  /** Record a decision made within the session. */
  async decisionMade(
    title: string,
    sections: Sections,
    options: RecordEventOptions = {},
  ): Promise<WriteResult> {
    return this.trackWrite(
      await this.client.recordEvent(this.projectId, title, sections, {
        ...options,
        type: "decision",
        sessionId: this.sessionId,
      }),
      "decision",
      options.status ?? "completed",
      sections,
    );
  }

  /** Record a task state change within the session. */
  async taskStateChange(
    title: string,
    sections: Sections,
    options: TaskStateOptions,
  ): Promise<WriteResult> {
    const { outstanding, ...rest } = options;
    return this.trackWrite(
      await this.client.recordEvent(this.projectId, title, sections, {
        ...rest,
        type: "task",
        sessionId: this.sessionId,
      }),
      "task",
      options.status,
      sections,
      outstanding,
    );
  }

  /** Capture content for global memory (approval-gated, as always). */
  async rememberGlobal(
    title: string,
    sections: Sections,
    options: RememberGlobalOptions = {},
  ): Promise<RememberGlobalResult> {
    return this.track(
      await this.client.rememberGlobal(this.projectId, title, sections, {
        ...options,
        sessionId: this.sessionId,
      }),
    );
  }

  // -- explicit handover notes -------------------------------------------------------

  private noteText(text: string): string | null {
    try {
      return prepareNoteText(text, this.client.excludePatterns, "note");
    } catch (error) {
      if (error instanceof CaptureFiltered) {
        this.filteredNotes += 1;
        return null;
      }
      throw error;
    }
  }

  /** Add an outstanding item to the exit handover. */
  noteOutstanding(text: string): void {
    const cleaned = this.noteText(text);
    if (cleaned) HandoverTracker.add(this.tracker.outstanding, cleaned);
  }

  /** Add a blocker to the exit handover. */
  noteBlocker(text: string): void {
    const cleaned = this.noteText(text);
    if (cleaned) HandoverTracker.add(this.tracker.blockers, cleaned);
  }

  /** Add a failed approach to the exit handover. */
  noteFailedApproach(text: string): void {
    const cleaned = this.noteText(text);
    if (cleaned) HandoverTracker.add(this.tracker.failedApproaches, cleaned);
  }

  /** Mark an existing record as completed by this session. */
  noteCompleted(tymelineId: string): void {
    HandoverTracker.add(this.tracker.completed, String(tymelineId));
    this.tracker.inProgress.delete(String(tymelineId));
  }

  /** Reference an existing decision in the exit handover. */
  noteDecision(tymelineId: string): void {
    HandoverTracker.add(this.tracker.decisions, String(tymelineId));
  }

  /** Mark a task as in progress in the exit handover. */
  noteInProgress(taskId: string, status = "started"): void {
    this.tracker.inProgress.set(String(taskId), status);
  }

  /** Set the next-agent instructions for the exit handover. */
  setNextAgentInstructions(text: string): void {
    const cleaned = this.noteText(text);
    if (cleaned) this.nextInstructionsOverride = cleaned;
  }
}
