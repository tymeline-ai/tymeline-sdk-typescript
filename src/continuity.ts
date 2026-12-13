/**
 * Session continuity helpers, shared by the client and its
 * sessions: structured-handover payload preparation, spool-reference
 * resolution, correction-supersede derivation, the resume view, and
 * the per-session work tracker. Mirrors the Python SDK's
 * `tymeline_sdk.continuity`.
 */

import { CaptureFiltered } from "./errors.js";
import { redactSecrets } from "./redaction.js";
import type {
  Briefing,
  HandoverPayload,
  HandoverResult,
  InProgressEntry,
  ResumeInfo,
  Sections,
} from "./types.js";

export const SPOOL_REF_PREFIX = "SPOOLREF:";

export function spoolRef(spoolId: string): string {
  return `${SPOOL_REF_PREFIX}${spoolId}`;
}

export function isSpoolRef(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(SPOOL_REF_PREFIX);
}

function excluded(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/** Exclusion-check then redact a note string (throws CaptureFiltered). */
export function prepareNoteText(
  text: string,
  patterns: RegExp[],
  what = "content",
): string {
  const value = text === undefined || text === null ? "" : String(text);
  if (excluded(value, patterns)) {
    throw new CaptureFiltered(`${what} excluded by capture filter`);
  }
  return redactSecrets(value);
}

/** The manifest hash a briefing was derived from (`generated_from`). */
export function briefingManifestSha256(
  briefing: Briefing | null | undefined,
): string | undefined {
  if (!briefing || typeof briefing !== "object") return undefined;
  const generated = briefing.generated_from;
  if (typeof generated === "string" && generated) return generated;
  const manifest = (briefing as Record<string, unknown>).manifest_sha256;
  return typeof manifest === "string" && manifest ? manifest: undefined;
}

function cleanTextList(values: string[] | undefined, patterns: RegExp[]): string[] {
  const cleaned: string[] = [];
  for (const value of values ?? []) {
    if (isSpoolRef(value)) {
      cleaned.push(value);
      continue;
    }
    const text = value === undefined || value === null ? "" : String(value);
    if (excluded(text, patterns)) continue;
    cleaned.push(redactSecrets(text));
  }
  return cleaned;
}

/**
 * Filter a structured handover payload before it leaves the process:
 * secrets redacted from every text field, excluded list items dropped,
 * record ids (and spool references) untouched. Undefined fields stay
 * omitted so the server reports them as missing.
 */
export function prepareHandoverBody(
  payload: HandoverPayload,
  patterns: RegExp[],
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of ["completed", "decisions"] as const) {
    const value = payload[field];
    if (value !== undefined) {
      body[field] = value.map((v) => (isSpoolRef(v) ? v: String(v)));
    }
  }
  if (payload.inProgress !== undefined) {
    body.in_progress = payload.inProgress.map((entry) => ({
      task_id: String(entry.taskId ?? ""),
      status: entry.status,
    }));
  }
  const snakeLists: [keyof HandoverPayload, string][] = [
    ["blockers", "blockers"],
    ["outstanding", "outstanding"],
    ["failedApproaches", "failed_approaches"],
  ];
  for (const [camel, snake] of snakeLists) {
    const value = payload[camel] as string[] | undefined;
    if (value !== undefined) body[snake] = cleanTextList(value, patterns);
  }
  if (payload.nextAgentInstructions !== undefined) {
    body.next_agent_instructions = redactSecrets(
      String(payload.nextAgentInstructions),
    );
  }
  return body;
}

/** Assemble a handover body, defaulting keyword lists to `[]`. */
export function buildHandoverBody(
  payload: HandoverPayload,
  patterns: RegExp[],
): Record<string, unknown> {
  const assembled: HandoverPayload = {
    completed: payload.completed ?? [],
    inProgress: payload.inProgress ?? [],
    decisions: payload.decisions ?? [],
    blockers: payload.blockers ?? [],
    outstanding: payload.outstanding ?? [],
    failedApproaches: payload.failedApproaches ?? [],
  };
  if (payload.nextAgentInstructions !== undefined) {
    assembled.nextAgentInstructions = payload.nextAgentInstructions;
  }
  return prepareHandoverBody(assembled, patterns);
}

/**
 * Substitute spool references with replayed server ids. References
 * whose writes have not landed are dropped rather than sent as
 * unknown ids.
 */
export function resolveHandoverRefs(
  body: Record<string, unknown>,
  ackedResults: Map<string, string>,
): { resolved: Record<string, unknown>; unresolved: string[] } {
  const resolved: Record<string, unknown> = { ...body };
  const unresolved: string[] = [];
  const resolveId = (value: unknown): string | null => {
    if (isSpoolRef(value)) {
      const real = ackedResults.get(value.slice(SPOOL_REF_PREFIX.length));
      if (real) return real;
      unresolved.push(value);
      return null;
    }
    return typeof value === "string" ? value: null;
  };
  for (const field of ["completed", "decisions"]) {
    const value = resolved[field];
    if (Array.isArray(value)) {
      resolved[field] = value
        .map(resolveId)
        .filter((v): v is string => v !== null);
    }
  }
  const inProgress = resolved.in_progress;
  if (Array.isArray(inProgress)) {
    const entries: { task_id: string; status: unknown }[] = [];
    for (const entry of inProgress as { task_id?: unknown; status?: unknown }[]) {
      const taskId = resolveId(entry.task_id);
      if (taskId) entries.push({ task_id: taskId, status: entry.status });
    }
    resolved.in_progress = entries;
  }
  return { resolved, unresolved };
}

/** Drop ids the server rejected as unknown (422 repair at replay). */
export function pruneUnknownIds(
  body: Record<string, unknown>,
  unknownIds: string[],
): Record<string, unknown> {
  const unknown = new Set(unknownIds);
  const pruned: Record<string, unknown> = { ...body };
  for (const field of ["completed", "decisions"]) {
    const value = pruned[field];
    if (Array.isArray(value)) {
      pruned[field] = value.filter((v) => !unknown.has(String(v)));
    }
  }
  const inProgress = pruned.in_progress;
  if (Array.isArray(inProgress)) {
    pruned.in_progress = (
      inProgress as { task_id?: unknown }[]
    ).filter((e) => !unknown.has(String(e.task_id)));
  }
  return pruned;
}

export interface ReplayRecordInfo {
  tymelineId: string;
  type?: string;
  status?: string;
  sessionId?: string;
  outstandingText: string;
  outcome: string;
}

/** Summarise a replayed spool entry for handover derivation. */
export function replayRecordInfo(
  kind: string,
  payload: Record<string, unknown>,
  response: Record<string, unknown>,
): ReplayRecordInfo | null {
  let body = payload;
  let ack: Record<string, unknown> = response;
  if (kind === "remember_global") {
    body = (payload.event ?? {}) as Record<string, unknown>;
    ack = (response.event ?? {}) as Record<string, unknown>;
  }
  const tymelineId = ack.tymeline_id;
  if (typeof tymelineId !== "string" || !tymelineId) return null;
  const sections = (body.sections ?? {}) as Record<string, unknown>;
  return {
    tymelineId,
    type: typeof body.type === "string" ? body.type: undefined,
    status: typeof body.status === "string" ? body.status: undefined,
    sessionId:
      typeof body.session_id === "string" ? body.session_id: undefined,
    outstandingText: String(sections["Outstanding actions"] ?? ""),
    outcome: String(sections.Outcome ?? ""),
  };
}

function dedup(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Build the full handover that supersedes a partial after spool
 * replay: the partial's derived content merged with the late records.
 * Deterministic; nothing is invented.
 */
export function mergeSupersedePayload(
  partial: HandoverResult,
  records: ReplayRecordInfo[],
  correctionIds: string[] = [],
): Record<string, unknown> {
  const completed: string[] = [...(partial.completed ?? [])];
  const decisions: string[] = [...(partial.decisions ?? [])];
  const inProgress = new Map<string, string>();
  for (const entry of partial.in_progress ?? []) {
    if (entry && typeof entry.task_id === "string") {
      inProgress.set(entry.task_id, String(entry.status));
    }
  }
  const blockers: string[] = [...(partial.blockers ?? [])];
  const outstanding: string[] = [...(partial.outstanding ?? [])];
  const failed: string[] = [...(partial.failed_approaches ?? [])];
  for (const rec of records) {
    const rid = rec.tymelineId;
    if (rec.type === "decision") decisions.push(rid);
    if (rec.type === "task") {
      if (rec.status === "completed" || rec.status === "verified") {
        inProgress.delete(rid);
        completed.push(rid);
      } else if (
        rec.status === "planned" ||
        rec.status === "started" ||
        rec.status === "blocked"
      ) {
        inProgress.set(rid, rec.status);
      }
    } else if (rec.status === "completed" || rec.status === "verified") {
      completed.push(rid);
    }
    const text = rec.outstandingText;
    if (text && text !== "None" && !outstanding.includes(text)) {
      outstanding.push(text);
    }
    if (rec.status === "blocked" || rec.status === "failed") {
      const blocker =
        text && text !== "None" ? text: `${rid}: ${rec.outcome}`;
      if (!blockers.includes(blocker)) blockers.push(blocker);
    }
    if (rec.status === "failed") failed.push(`${rid}: ${rec.outcome}`);
  }
  const partialId = partial.handover_id ?? partial.id;
  const corrections =
    correctionIds.length > 0 ? correctionIds.join(", ") : "none";
  return {
    completed: dedup(completed),
    in_progress: [...inProgress.entries()].map(([task_id, status]) => ({
      task_id,
      status,
    })),
    decisions: dedup(decisions),
    blockers,
    outstanding,
    failed_approaches: failed,
    next_agent_instructions:
      `Supersedes partial handover ${partialId} after spool replay; ` +
      `late records reconciled (corrections: ${corrections}). ` +
      "Continue the outstanding work above.",
  };
}

/**
 * Derive the resume view from a briefing (and the full latest
 * handover when fetched). Partial-handover content is labelled
 * inferred: server-derived, never confirmed by the departing agent.
 */
export function buildResumeInfo(
  briefing: Briefing,
  latestHandover?: HandoverResult | null,
): ResumeInfo {
  const continuity = briefing.continuity ?? {};
  const latest = latestHandover ?? continuity.latest_handover ?? null;
  const partialWarning = Boolean(latest?.partial);
  let outstanding: string[];
  let nextAgentInstructions: string;
  let blockers: string[];
  let inProgress: InProgressEntry[];
  let completed: string[];
  let decisions: string[];
  let failedApproaches: string[];
  let corrections: string[];
  if (latest) {
    outstanding = [...(latest.outstanding ?? [])];
    nextAgentInstructions = latest.next_agent_instructions ?? "";
    blockers = [...(latest.blockers ?? [])];
    inProgress = (latest.in_progress ?? []).map((e) => ({
      taskId: e.task_id,
      status: e.status,
    }));
    completed = [...(latest.completed ?? [])];
    decisions = [...(latest.decisions ?? [])];
    failedApproaches = [...(latest.failed_approaches ?? [])];
    corrections = (latest.corrections ?? []).map((c) =>
      typeof c === "string" ? c: String((c as { id?: unknown }).id ?? ""),
    );
  } else {
    outstanding = (briefing.outstanding_actions ?? [])
      .map((o) =>
        o && typeof o === "object"
          ? String((o as { text?: unknown }).text ?? "")
          : "",
      )
      .filter(Boolean);
    nextAgentInstructions = briefing.recommended_next_action ?? "";
    blockers = (briefing.blockers ?? [])
      .filter((b): b is Record<string, unknown> =>
        Boolean(b && typeof b === "object"),
      )
      .map((b) => `${String(b.tymeline_id ?? "")}: ${String(b.outcome ?? "")}`);
    inProgress = [];
    completed = [];
    decisions = [];
    failedApproaches = [];
    corrections = [];
  }
  return {
    briefing,
    latestHandover: latest,
    outstanding,
    outstandingInferred: partialWarning,
    nextAgentInstructions,
    partialWarning,
    orphanedSessions: [...(continuity.orphaned_sessions ?? [])],
    conflicts: [...(continuity.conflicts ?? briefing.conflicts ?? [])],
    activeSessions: [...(continuity.active_sessions ?? [])],
    blockers,
    inProgress,
    completed,
    decisions,
    failedApproaches,
    corrections,
    briefingManifestSha256: briefingManifestSha256(briefing),
  };
}

function meaningful(text: unknown): boolean {
  return Boolean(text) && String(text).trim() !== "" && String(text).trim() !== "None";
}

/**
 * Handover content tracked during a session. Record references are
 * server ids when the write landed live, or `SPOOLREF:<spool_id>`
 * placeholders when it spooled; placeholders resolve at replay.
 */
export class HandoverTracker {
  readonly completed: string[] = [];
  readonly inProgress = new Map<string, string>();
  readonly decisions: string[] = [];
  readonly blockers: string[] = [];
  readonly outstanding: string[] = [];
  readonly failedApproaches: string[] = [];

  static add(values: string[], value: string): void {
    if (value && !values.includes(value)) values.push(value);
  }

  trackWrite(
    ack: Record<string, unknown>,
    options: {
      type: string;
      status: string;
      sections: Sections;
      outstanding?: string;
    },
  ): void {
    if (!ack || ack.filtered === true) return;
    const ref =
      typeof ack.tymeline_id === "string"
        ? ack.tymeline_id
        : ack.spooled === true && typeof ack.spool_id === "string"
          ? spoolRef(ack.spool_id)
          : null;
    if (options.outstanding) {
      HandoverTracker.add(this.outstanding, options.outstanding);
    }
    const sectionOut = options.sections?.["Outstanding actions"] ?? "";
    if (meaningful(sectionOut)) {
      HandoverTracker.add(this.outstanding, String(sectionOut));
    }
    if (!ref) return;
    if (options.type === "decision") HandoverTracker.add(this.decisions, ref);
    if (options.type === "task") {
      if (options.status === "completed" || options.status === "verified") {
        this.inProgress.delete(ref);
        HandoverTracker.add(this.completed, ref);
      } else if (
        options.status === "planned" ||
        options.status === "started" ||
        options.status === "blocked"
      ) {
        this.inProgress.set(ref, options.status);
      }
    } else if (options.status === "completed" || options.status === "verified") {
      HandoverTracker.add(this.completed, ref);
    }
    if (options.status === "blocked" || options.status === "failed") {
      const outcome = String(options.sections?.Outcome ?? "");
      const blocker = meaningful(sectionOut)
        ? String(sectionOut)
        : `${ref}: ${outcome}`;
      HandoverTracker.add(this.blockers, blocker);
    }
    if (options.status === "failed") {
      HandoverTracker.add(
        this.failedApproaches,
        `${ref}: ${String(options.sections?.Outcome ?? "")}`,
      );
    }
  }

  payload(nextAgentInstructions: string): HandoverPayload {
    return {
      completed: [...this.completed],
      inProgress: [...this.inProgress.entries()].map(([taskId, status]) => ({
        taskId,
        status,
      })),
      decisions: [...this.decisions],
      blockers: [...this.blockers],
      outstanding: [...this.outstanding],
      failedApproaches: [...this.failedApproaches],
      nextAgentInstructions,
    };
  }
}
