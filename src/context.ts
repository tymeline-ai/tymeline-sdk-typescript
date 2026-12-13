/**
 * Context assembly and briefing-summary helpers.
 *
 * Standalone functions over a request function matching the client's
 * internal request helper; `TymelineClient` exposes them as methods
 * (`assembleContext`, and a summary-capable `getBriefing` overload).
 *
 * `getBriefingWithSummary` sends the caller's BYOK key in the
 * `X-LLM-API-Key` header only — never stored.
 */

import type { Briefing } from "./types.js";

export interface ContextFilters {
  types?: string[];
  status?: string | string[];
  since?: string;
  until?: string;
  tags?: string[];
  agentId?: string;
  includeArchived?: boolean;
}

export interface ContextRequest {
  /** Question or topic; empty string is browse mode. */
  query: string;
  /** Hard ceiling on returned memory content tokens (1..200000). */
  tokenBudget: number;
  projectId?: string;
  projectIds?: string[];
  filters?: ContextFilters;
  /** Recall debug (Q2): adds scores/exclusions, never changes ranking. */
  debug?: boolean;
  includeProvenance?: boolean;
  tokenizer?: string;
}

export interface ScoreComponents {
  full_text: number;
  vector: number;
  recency: number;
  importance: number;
}

export interface ContextProvenance {
  path: string;
  tymeline_id: string;
  sha256?: string;
  line_start?: number;
  line_end?: number;
}

export interface ContextBlock {
  tymeline_id: string;
  path: string;
  project_id?: string;
  timestamp: string;
  type: string;
  status: string;
  content: string;
  tokens: number;
  score: number;
  score_components: ScoreComponents;
  why_selected: string;
  provenance: ContextProvenance;
  superseded: boolean;
  [key: string]: unknown;
}

export interface ContextDebugCandidate {
  tymeline_id: string;
  path: string;
  project_id: string;
  timestamp: string;
  components: ScoreComponents;
  combined: number;
  tokens: number;
  included: boolean;
  exclusion_reason: "filtered" | "superseded" | "over_budget" | "below_threshold" | null;
}

export interface ContextResponse {
  request_id: string;
  project_id: string | null;
  project_ids: string[];
  query: string;
  token_budget: number;
  tokens_used: number;
  tokenizer: string;
  blocks: ContextBlock[];
  excluded_summary: {
    filtered: number;
    over_budget: number;
    superseded: number;
    below_threshold: number;
  };
  budget: {
    budget: number;
    used: number;
    blocks_included: number;
    blocks_excluded: number;
  };
  importance_source: string;
  weights?: Record<string, number>;
  debug?: {
    weights: Record<string, number>;
    min_score: number;
    tokenizer: string;
    importance_source: string;
    candidates: ContextDebugCandidate[];
  };
  [key: string]: unknown;
}

export interface BriefingOptions {
  /** Opt in to the derived BYOK summary (Q5; off by default). */
  summary?: boolean;
  /** BYOK key for this call only; sent as X-LLM-API-Key, never stored. */
  llmApiKey?: string;
  model?: string;
}

export type ContextQueryValue = string | number | boolean | undefined | null;

export interface ContextRequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  query?: Record<string, ContextQueryValue>;
  headers?: Record<string, string>;
}

/** The client's internal request helper shape (see client.ts). */
export type ContextRequestFn = (
  method: string,
  path: string,
  options?: ContextRequestOptions,
) => Promise<unknown>;

/** Build the POST /v1/context body (snake_case wire format). */
export function buildContextBody(
  options: ContextRequest,
): Record<string, unknown> {
  const hasProject = options.projectId !== undefined;
  const hasProjects = options.projectIds !== undefined;
  if (hasProject === hasProjects) {
    throw new TypeError(
      "assembleContext requires exactly one of projectId or projectIds",
    );
  }
  const body: Record<string, unknown> = {
    query: options.query,
    token_budget: options.tokenBudget,
  };
  if (hasProject) body.project_id = options.projectId;
  else body.project_ids = [...(options.projectIds ?? [])];
  if (options.filters !== undefined) {
    const f = options.filters;
    const filters: Record<string, unknown> = {};
    if (f.types !== undefined) filters.types = [...f.types];
    if (f.status !== undefined) filters.status = f.status;
    if (f.since !== undefined) filters.since = f.since;
    if (f.until !== undefined) filters.until = f.until;
    if (f.tags !== undefined) filters.tags = [...f.tags];
    if (f.agentId !== undefined) filters.agent_id = f.agentId;
    if (f.includeArchived !== undefined) {
      filters.include_archived = f.includeArchived;
    }
    body.filters = filters;
  }
  if (options.debug) body.debug = true;
  if (options.includeProvenance === false) body.include_provenance = false;
  if (options.tokenizer !== undefined) body.tokenizer = options.tokenizer;
  return body;
}

/** Assemble ranked context within a token budget. */
export async function assembleContext(
  requestFn: ContextRequestFn,
  options: ContextRequest,
): Promise<ContextResponse> {
  return (await requestFn("POST", "/v1/context", {
    body: buildContextBody(options),
  })) as ContextResponse;
}

/**
 * Pre-execution briefing with the optional BYOK
 * summary. Deterministic sections are always present; the summary,
 * when requested, arrives in a derived `summary` field.
 */
export async function getBriefingWithSummary(
  requestFn: ContextRequestFn,
  projectId: string,
  options: BriefingOptions = {},
): Promise<Briefing> {
  const query: Record<string, ContextQueryValue> = {};
  if (options.summary) query.summary = "true";
  if (options.model !== undefined) query.model = options.model;
  const headers: Record<string, string> | undefined =
    options.llmApiKey !== undefined
      ? { "X-LLM-API-Key": options.llmApiKey }
      : undefined;
  return (await requestFn(
    "GET",
    `/v1/projects/${encodeURIComponent(projectId)}/briefing`,
    { query, headers },
  )) as Briefing;
}
