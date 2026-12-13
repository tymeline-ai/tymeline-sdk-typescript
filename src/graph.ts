/**
 * Knowledge-graph client helpers.
 *
 * Standalone functions taking the client's request function;
 * `TymelineClient` exposes them as methods delegating here.
 * Responses are the server's raw JSON objects (unknown fields
 * preserved), typed loosely like the rest of the SDK.
 *
 * Surfacing: inferred edges below 0.75 confidence are
 * not returned by default. `includeBelowThreshold` is a test/admin
 * escape hatch. No inferred edge is ever auto-promoted:
 * `proposeGraphEdge` only creates a pending approval, and
 * `decideGraphApproval` requires a human principal with the promote
 * scope .
 */

export type GraphQueryValue = string | number | boolean | undefined | null;

export interface GraphRequestOptions {
  body?: unknown;
  query?: Record<string, GraphQueryValue>;
}

/** Matches `TymelineClient`'s private `request(method, path, options)`. */
export type GraphRequestFn = (
  method: string,
  path: string,
  options?: GraphRequestOptions,
) => Promise<unknown>;

// -- response shapes (server JSON, snake_case) ------------------------------

export interface GraphNode {
  node_id: string;
  tymeline_id: string | null;
  type: string;
  project_id: string | null;
  path: string | null;
  title: string | null;
  timestamp: string | null;
  status: string | null;
  agent_id: string | null;
  session_id: string | null;
  /** True for stub nodes: a referenced TYM- id with no record. */
  missing: boolean;
  /** True for wikilink reference nodes with no resolved file. */
  unresolved: boolean;
  tags: string[];
  provenance: { path: string | null; tymeline_id: string | null };
  /** BFS distance from the root (neighbours responses only). */
  depth?: number;
  [key: string]: unknown;
}

export interface GraphEdge {
  edge_id: string;
  source_id: string;
  target_id: string;
  type: string;
  /** False for inferred edges (derived only, never auto-promoted). */
  explicit: boolean;
  confidence: number;
  source_path: string | null;
  source_line: number | null;
  source_field: string | null;
  project_id: string | null;
  provenance: {
    source_path: string | null;
    source_line: number | null;
    source_field: string | null;
  };
  /** Orientation relative to traversal (neighbours/path responses). */
  direction?: "out" | "in";
  [key: string]: unknown;
}

export interface NeighboursResponse {
  root: string;
  depth: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
  max_nodes: number;
  manifest_sha256: string;
  [key: string]: unknown;
}

export interface PathResponse {
  from: string;
  to: string;
  found: boolean;
  length: number | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
  max_depth: number;
  manifest_sha256: string;
  [key: string]: unknown;
}

export interface Supernode {
  community_id: string;
  node_count: number;
  type_counts: Record<string, number>;
  sample_ids: string[];
  internal_edge_count: number;
  derived: true;
  [key: string]: unknown;
}

export interface SupernodeEdgeAggregate {
  source_community: string;
  target_community: string;
  edge_count: number;
  types: Record<string, number>;
  [key: string]: unknown;
}

export interface SubgraphResponse {
  form: "full" | "supernodes";
  project_id: string | null;
  types: string[] | null;
  since: string | null;
  until: string | null;
  limit: number;
  total_nodes: number;
  truncated: boolean;
  manifest_sha256: string;
  nodes?: GraphNode[];
  supernodes?: Supernode[];
  edges: GraphEdge[] | SupernodeEdgeAggregate[];
  [key: string]: unknown;
}

export interface CommunitySummary {
  community_id: string;
  size: number;
  dominant_types: Record<string, number>;
  top_nodes: {
    node_id: string;
    tymeline_id: string | null;
    type: string;
    path: string | null;
    title: string | null;
    score: number;
  }[];
  summary: string;
  derived: true;
  [key: string]: unknown;
}

export interface CommunitiesResponse {
  project_id: string | null;
  resolution: number;
  assignments: Record<string, string>;
  communities: CommunitySummary[];
  derived: true;
  manifest_sha256: string;
  [key: string]: unknown;
}

export interface ImportanceEntry {
  node_id: string;
  tymeline_id: string | null;
  type: string;
  project_id: string | null;
  score: number;
  path: string | null;
  title: string | null;
  missing: boolean;
  provenance: { path: string | null };
  [key: string]: unknown;
}

export interface ImportanceResponse {
  project_id: string | null;
  limit: number;
  total_nodes: number;
  results: ImportanceEntry[];
  derived: true;
  manifest_sha256: string;
  [key: string]: unknown;
}

export interface RelationshipEditResult {
  source_id: string;
  verb: string;
  target_id: string;
  action: string;
  changed: boolean;
  path: string;
  sha256: string;
  project_id: string | null;
  timeline_event_id: string | null;
  edge: GraphEdge | null;
  [key: string]: unknown;
}

export interface GraphApproval {
  id: string;
  approval_id: string;
  kind: "graph_edge";
  edge_id: string;
  source_id: string;
  target_id: string;
  edge_type: string;
  confidence: number;
  proposed_relationship: string;
  project_id: string | null;
  status: "pending" | "approved" | "rejected";
  proposed_by: string;
  proposer_kind: string;
  reason: string;
  created_at: string;
  decided_by?: string;
  decided_at?: string;
  decision_reason?: string;
  timeline_event_id?: string;
  [key: string]: unknown;
}

export interface GraphApprovalsResponse {
  approvals: GraphApproval[];
  [key: string]: unknown;
}

// -- option shapes (camelCase, mapped to the wire format) -------------------

export interface NeighboursOptions {
  depth?: number;
  edgeTypes?: string[];
  projectId?: string;
  includeInferred?: boolean;
  includeBelowThreshold?: boolean;
  maxNodes?: number;
}

export interface PathOptions {
  maxDepth?: number;
  edgeTypes?: string[];
  includeInferred?: boolean;
  includeBelowThreshold?: boolean;
}

export interface SubgraphOptions {
  projectId?: string;
  types?: string[];
  since?: string;
  until?: string;
  limit?: number;
  aggregate?: boolean;
  includeInferred?: boolean;
}

export interface CommunitiesOptions {
  projectId?: string;
  resolution?: number;
}

export interface ImportanceOptions {
  projectId?: string;
  limit?: number;
}

// -- helpers ------------------------------------------------------------------

function boolParam(value: boolean | undefined, fallback: boolean): string {
  return (value ?? fallback) ? "true" : "false";
}

function joinTypes(types: string[] | undefined): string | undefined {
  return types && types.length > 0 ? types.join(",") : undefined;
}

// -- queries --------------------------------------------------------------------

/** Bounded neighbourhood of a node (TYM- id or `ref:<slug>`). Read scope. */
export async function graphNeighbours(
  request: GraphRequestFn,
  nodeId: string,
  options: NeighboursOptions = {},
): Promise<NeighboursResponse> {
  return (await request(
    "GET",
    `/v1/graph/neighbours/${encodeURIComponent(nodeId)}`,
    {
      query: {
        depth: options.depth ?? 1,
        edge_types: joinTypes(options.edgeTypes),
        project_id: options.projectId,
        include_inferred: boolParam(options.includeInferred, true),
        include_below_threshold: boolParam(
          options.includeBelowThreshold,
          false,
        ),
        max_nodes: options.maxNodes,
      },
    },
  )) as NeighboursResponse;
}

/** Shortest graph path between two nodes, or `{found: false}`. Read scope. */
export async function graphPath(
  request: GraphRequestFn,
  fromId: string,
  toId: string,
  options: PathOptions = {},
): Promise<PathResponse> {
  return (await request("GET", "/v1/graph/path", {
    query: {
      from: fromId,
      to: toId,
      max_depth: options.maxDepth ?? 6,
      edge_types: joinTypes(options.edgeTypes),
      include_inferred: boolParam(options.includeInferred, true),
      include_below_threshold: boolParam(options.includeBelowThreshold, false),
    },
  })) as PathResponse;
}

/** Bounded subgraph (full or supernode form). Read scope. */
export async function graphSubgraph(
  request: GraphRequestFn,
  options: SubgraphOptions = {},
): Promise<SubgraphResponse> {
  return (await request("GET", "/v1/graph/subgraph", {
    query: {
      project_id: options.projectId,
      types: joinTypes(options.types),
      since: options.since,
      until: options.until,
      limit: options.limit ?? 500,
      aggregate: boolParam(options.aggregate, false),
      include_inferred: boolParam(options.includeInferred, true),
    },
  })) as SubgraphResponse;
}

/** Community assignments plus derived summaries. Read scope. */
export async function graphCommunities(
  request: GraphRequestFn,
  options: CommunitiesOptions = {},
): Promise<CommunitiesResponse> {
  return (await request("GET", "/v1/graph/communities", {
    query: {
      project_id: options.projectId,
      resolution: options.resolution ?? 1.0,
    },
  })) as CommunitiesResponse;
}

/** PageRank-ranked nodes with scores and provenance. Read scope. */
export async function graphImportance(
  request: GraphRequestFn,
  options: ImportanceOptions = {},
): Promise<ImportanceResponse> {
  return (await request("GET", "/v1/graph/importance", {
    query: {
      project_id: options.projectId,
      limit: options.limit ?? 50,
    },
  })) as ImportanceResponse;
}

// -- writes -----------------------------------------------------------------------

/**
 * Add/remove a frontmatter relationship (write scope). Writes Markdown
 * through the server write path; Decision/Task sources also produce a
 * Timeline entry.
 */
export async function editRelationship(
  request: GraphRequestFn,
  sourceId: string,
  verb: string,
  targetId: string,
  action: "add" | "remove" = "add",
): Promise<RelationshipEditResult> {
  return (await request("POST", "/v1/graph/edges", {
    body: {
      source_id: sourceId,
      verb,
      target_id: targetId,
      action,
    },
  })) as RelationshipEditResult;
}

/**
 * Propose promoting a surfaced inferred edge (promote-propose scope).
 * Creates a pending approval; Markdown is unchanged until a human
 * approves.
 */
export async function proposeGraphEdge(
  request: GraphRequestFn,
  edgeId: string,
  reason = "",
): Promise<GraphApproval> {
  return (await request(
    "POST",
    `/v1/graph/edges/inferred/${encodeURIComponent(edgeId)}/propose`,
    { body: { reason } },
  )) as GraphApproval;
}

/** List graph-edge promotion approvals. Read scope. */
export async function listGraphApprovals(
  request: GraphRequestFn,
  status?: string,
): Promise<GraphApprovalsResponse> {
  return (await request("GET", "/v1/graph/approvals", {
    query: { status },
  })) as GraphApprovalsResponse;
}

/**
 * Approve/reject a graph-edge proposal (human + promote scope).
 * Approval writes the relationship into the source record's
 * frontmatter with audit and a Timeline entry.
 */
export async function decideGraphApproval(
  request: GraphRequestFn,
  approvalId: string,
  approve = true,
  reason = "",
): Promise<GraphApproval> {
  const verb = approve ? "approve" : "reject";
  return (await request(
    "POST",
    `/v1/graph/approvals/${encodeURIComponent(approvalId)}/${verb}`,
    { body: { reason } },
  )) as GraphApproval;
}

/** Approve a graph-edge proposal (human + promote scope). */
export async function approveGraphEdge(
  request: GraphRequestFn,
  approvalId: string,
  reason = "",
): Promise<GraphApproval> {
  return decideGraphApproval(request, approvalId, true, reason);
}

/** Reject a graph-edge proposal (human + promote scope). */
export async function rejectGraphEdge(
  request: GraphRequestFn,
  approvalId: string,
  reason = "",
): Promise<GraphApproval> {
  return decideGraphApproval(request, approvalId, false, reason);
}
