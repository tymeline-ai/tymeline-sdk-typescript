# Tymeline TypeScript SDK

Tymeline · Portable Persistent memory, the source of truth

The TypeScript SDK for **Tymeline**, the portable memory platform built on an
openly documented Markdown vault format. It speaks REST API `/v1` and mirrors
the Python SDK's behaviour exactly: capture filters redact secrets before
anything leaves the process, writes are idempotent across retries, and
undeliverable writes spool durably to disk for ordered replay — a spool
written by one SDK can be replayed by the other.

Requires **Node.js ≥ 18** (the SDK uses the global `fetch`). It has no
runtime dependencies.

## Install

```sh
npm install @tymeline/sdk
```

```ts
import { TymelineClient } from "@tymeline/sdk";
```

## Quickstart

```ts
import { TymelineClient } from "@tymeline/sdk";

const client = new TymelineClient({
  baseUrl: "http://127.0.0.1:8765", // default
  apiKey: process.env.TYMELINE_API_KEY,
  agentId: "my-agent",
});

const ack = await client.remember({
  projectId: "my-project",
  type: "timeline_event",
  title: "Implemented the parser",
  sections: {
    Action: "Implemented the parser.",
    Reason: "Needed for launch.",
    Execution: "Wrote the code and tests.",
    Outcome: "Works.",
    Decisions: "None",
    "Outstanding actions": "None",
    "Next agent instructions": "Continue with the exporter.",
  },
});
console.log(ack.tymeline_id);

const found = await client.searchMemory("parser", { projectId: "my-project" });
const briefing = await client.getBriefing("my-project");
```

Project ids are lower-case slugs, and the project must already exist in the
vault. See `examples/quickstart.mjs` for a runnable version.

## Authentication

Pass exactly one credential in the client options:

- `apiKey` — a scoped agent key, sent as `X-API-Key` (the usual choice
  for agents);
- `accessToken` — a static OAuth access token, sent as
  `Authorization: Bearer`;
- `tokenProvider` — a (possibly async) callable returning the current
  access token, awaited before every request.

`agentId` is the principal id events are attributed to: the agent id
for keys, the human principal id for OAuth tokens.

On a 401 the client attempts one refresh and retries the request once.
Refresh comes from `tokenRefresher` when given (return the new access
token, a full token pair, or nothing after updating the provider's
store), otherwise from the OAuth helper when `oauthClientId` and
`refreshToken` are configured. Rotated token pairs are passed to
`onTokenRefresh` so you can persist them — refresh tokens rotate on
every use, and reusing an old one revokes the whole token family, so
persistence must keep up. `client.updateTokens(access, refresh)`
replaces the stored pair after an out-of-band re-authorisation.

### OAuth for humans

The SDK implements the authorisation-code flow with PKCE (S256).
Humans authorise in the browser; the SDK builds the URL and exchanges
the returned code:

```ts
import { TymelineClient, exchangeCode, startAuthorization } from "@tymeline/sdk";

const request = startAuthorization("http://127.0.0.1:8765", {
  clientId: "tymeline-cli",
  redirectUri: "http://localhost:8766/callback",
  scopes: ["read", "write", "promote"],
});
// Send the human's browser to request.url; keep request.codeVerifier
// and request.state for the callback, and verify the returned state.

const tokens = await exchangeCode("http://127.0.0.1:8765", {
  code: callbackCode,
  redirectUri: "http://localhost:8766/callback",
  clientId: "tymeline-cli",
  codeVerifier: request.codeVerifier,
});

const client = new TymelineClient({
  accessToken: tokens.access_token,
  agentId: "founder",
  refreshToken: tokens.refresh_token,
  oauthClientId: "tymeline-cli",
  onTokenRefresh: persistTokens, // your storage callback
});
```

`refreshTokens` and `revokeToken` cover rotation and sign-out;
`generatePkcePair`, `codeChallengeFor` and `buildAuthorizeUrl` are
available for custom flows. Scopes are `read`, `write`,
`promote-propose` and `promote`; `promote` is human-only.

## Agent administration and keys

Human principals (holding the `promote` scope) manage the registry and
key lifecycle through the client:

```ts
await human.registerAgent({
  agentId: "parser-bot",
  displayName: "Parser Bot",
  scopes: ["read", "write"],
  projectScopes: { "my-project": ["read", "write"] },
});
const issued = await human.issueKey("parser-bot", {
  scopes: ["read", "write"],
  label: "ci",
});
console.log(issued.api_key); // shown only once — store it immediately

await human.listAgents();
await human.getAgent("parser-bot");
await human.listKeys("parser-bot"); // metadata only, never secrets
const rotated = await human.rotateKey("parser-bot", issued.key_id, {
  graceSeconds: 300,
});
await human.revokeKey("parser-bot", rotated.key_id);
await human.updateAgent("parser-bot", { status: "disabled" });
```

Administrative calls throw typed errors and never spool. Proposing a
promotion (`proposePromotion`, and the promotion step of
`rememberGlobal`) requires the `promote-propose` scope and answers 403
without it: local agent keys are granted `promote-propose` by default,
while hosted keys need an explicit grant.

## Sessions: automatic capture and continuity

A session emits Timeline events as work happens — hook events for
completed actions, decisions and task state changes — and records a
structured handover on end, without manual event calls:

```ts
const session = client.session("my-project");
await session.start();
await session.actionCompleted("Shipped the fix", { Action: "…" }, {
  outstanding: "Write the release notes",
});
await session.decisionMade("Chose the approach", { Decisions: "…" });
await session.taskStateChange("Exporter", { Action: "…" }, { status: "started" });
await session.end();
```

Sessions implement `Symbol.asyncDispose`, so `await using session = …` ends
the session (and records the handover) at scope exit. Pass the error that
ended the session to `end(error)` to record a failed outcome. Writes that
could not be delivered live are collected on `session.spooled`.

Sessions are briefing-first and server-issued where possible. `start()`
fetches the project briefing, then opens a server session
(`POST /v1/sessions`) passing the briefing's manifest hash as
`briefingManifestSha256`, so the session records the state it started
from; the briefing's continuity view is available as
`session.resumeInfo` (with `session.inheritedOutstanding`,
`session.partialWarning` and `session.outstandingInferred`). Server
boundaries are canonical: a server-issued session emits no
boundary events of its own, so exactly one start/end pair exists per
session — `start()` returns `null` and `end()` returns
`event: null` for server sessions. `session.serverIssued` and
`session.serverSession` expose the outcome, and `end()` returns the
ended record as `serverSession`. When the server cannot issue a
session — unreachable, or an older server — the session falls back to
a locally generated id, emits its own boundary events and spools,
exactly as before (see *Offline adoption* below). The underlying
endpoints are also available directly as `createSession`,
`getSession`, `endSession`, `heartbeat`, `createStructuredHandover`,
`getLatestHandover`, `getSessionHandover`, `listSessions` and
`sweepSessions`.

### Heartbeat

A server-issued session heartbeats on an unref'd `setInterval` timer
so it is never mistaken for an orphan while the agent is alive, and
the timer never keeps the process running. The interval is
`heartbeatIntervalMs` on the client or per session (default 60000;
`0` disables):

```ts
const client = new TymelineClient({ ..., heartbeatIntervalMs: 30000 });
const session = client.session("my-project", { heartbeatIntervalMs: 15000 });
```

Failures are recorded on `session.heartbeatErrors` rather than
thrown; `session.heartbeatCount` counts successful beats and
`session.heartbeatNow()` sends one immediately.

### Structured handover on end

The session tracks completed work, in-progress tasks, decisions,
blockers and outstanding items from the hook calls, plus explicit
notes (`noteOutstanding`, `noteBlocker`, `noteFailedApproach`,
`noteCompleted`, `noteDecision`, `noteInProgress`,
`setNextAgentInstructions`). `end()` records the structured handover
(`POST /v1/sessions/{id}/handover`), which ends the server session
and links the handover chain:

```ts
const session = client.session("my-project");
await session.start();
await session.taskStateChange("Exporter", { Action: "…" }, {
  status: "started", outstanding: "Finish the exporter",
});
session.noteBlocker("Waiting on review");
const end = await session.end();
// end.handover holds the recorded handover
```

Pass `handoverOnExit: false` to end without a handover. If the
handover fails validation, `end()` falls back to a plain session end
and keeps the failure on `session.handoverError` (and
`end.handoverError`) — a `TymelineHandoverValidationError` carrying
`missingFields`, `unknownIds` and `invalidFields` — rather than
losing it silently; a failed fallback end is kept on
`session.endSessionError`. `session.handover()` records the handover
explicitly and throws the typed error; `session.handoverPayload()`
shows what would be sent. The tracked views are readable at any
time: `completedIds`, `decisionIds`, `inProgress`, `blockers`,
`outstandingItems`.

### Resuming work

`client.resume(projectId)` returns the continuity view a starting
agent needs: `briefing`, `latestHandover`, `outstanding`,
`nextAgentInstructions`, `partialWarning`, `outstandingInferred`,
`orphanedSessions`, `conflicts` and `activeSessions`. When the latest
handover is a partial (derived by the server after the previous agent
vanished), `partialWarning` and `outstandingInferred` are `true`: the
outstanding work is inferred from the departed agent's records, not
confirmed by it, and must be treated accordingly.

```ts
const info = await client.resume("my-project");
if (info.partialWarning) {
  console.log("Previous agent vanished; outstanding work is inferred:");
  console.log(info.outstanding);
}

const session = client.resumeSession("my-project");
await session.start();
// session.inheritedOutstanding is already populated
```

`session.resume()` refreshes the view mid-session.

### Offline adoption and correction supersede

Offline (local-id) sessions keep emitting boundary events and spool
in order, including a structured handover whose references to spooled
writes resolve to server ids at replay. On replay the server adopts
the local boundaries as canonical; `session.flushSpool()` records
the adopted ids on `session.canonicalBoundaries`, and the flush
summary reports `adopted_sessions`. If replayed writes land after
the session was closed-partial (the agent was killed and swept), the
acks carry `correction_id`; by default (`supersedeCorrections: true`
on the client or session) the flush then records a full handover
superseding the partial, reported under `corrections` and
`superseding_handovers` in the summary and as
`session.supersedingHandover`.

Content intended for global memory goes through `rememberGlobal`, which
records the event in the project and proposes a promotion; nothing reaches
global memory without human approval.

## Offline spool

When a write cannot be delivered — network failure, or `429`/`503` after
retries — it is appended to a durable JSON Lines spool and the call returns
`{ spooled: true, spool_id, idempotency_key }` instead of throwing. Replay
the spool when connectivity returns:

```ts
const result = await client.flushSpool();
// { replayed, dead_lettered, remaining,
//   results: [{ spool_id, kind, status, tymeline_id?, error?,
//               correction_id?, boundary_adopted?, ... }],
//   corrections, superseding_handovers, adopted_sessions }
```

Entries replay in order. A retryable failure (network, `429`, `5xx`) stops
the flush with the rest still queued (`status: "pending"`); a permanently
rejected entry (other `4xx`) is moved to the dead-letter file
(`status: "dead"`) and replay continues. Each entry carries its original
idempotency key, so replay never duplicates a record.

The spool defaults to `~/.tymeline/spool-{agentId}.jsonl` (or
`$TYMELINE_SPOOL_PATH`); pass `spoolPath` to choose a location, or
`spoolPath: false` to disable spooling (offline writes then throw
`TymelineNetworkError`). Spool files are created mode `0600`, appended with
fsync, and survive `SIGKILL`.

### Encryption at rest

Set `TYMELINE_SPOOL_KEY` to a base64- or hex-encoded 32-byte key to encrypt
spool entries with AES-256-GCM:

```sh
export TYMELINE_SPOOL_KEY="$(head -c 32 /dev/urandom | base64)"
```

A set-but-invalid key throws `SpoolError` at client construction — the spool
fails closed rather than writing plaintext you believed was encrypted.
Plaintext and encrypted lines may be mixed in one file, and the envelope is
readable by the Python SDK (and vice versa).

## Capture filters

Filters run before anything is sent or spooled:

- **Secret redaction.** Secret-shaped strings (private keys, `sk-…`,
  `sk-ant-…`, `tym_…`, `AKIA…`, GitHub/GitLab/Slack/Google tokens, bearer
  tokens, JWTs, and `password=`/`api_key=`-style assignments) are replaced
  with `[REDACTED: secret-shaped content not captured]` in titles, section
  values, tags and promotion reasons.
- **Exclusions.** Content matching any `excludePatterns` entry drops the
  whole write: the call returns `{ filtered: true }` and nothing is sent or
  spooled.

```ts
const client = new TymelineClient({
  apiKey, agentId,
  excludePatterns: ["TOPSECRET", /internal-only/],
});
```

## Errors

Every failure is a `TymelineError` carrying `status`, `code`, `message` and
the server's `requestId`, with subclasses for the common cases:

| Class | When |
|---|---|
| `TymelineAuthError` | `401` — missing or invalid credential (after one refresh attempt, when configured) |
| `TymelinePermissionError` | `403` — scope, project or principal binding |
| `TymelineNotFoundError` | `404` |
| `TymelineValidationError` | other `4xx` — schema or semantic rejection |
| `TymelineHandoverValidationError` | `422` handover rejection — carries `missingFields`, `unknownIds`, `invalidFields` |
| `TymelineRateLimitError` | `429` — exposes `reset` (epoch seconds) and `retryAfterMs` |
| `TymelineServerError` | `5xx` |
| `TymelineNetworkError` | DNS, connection or timeout failure |

Retries apply to `429`, `5xx` and network failures: exponential backoff
(200 ms × 2^attempt plus jitter, capped at 5 s), honouring `Retry-After`
and `RateLimit-Reset`. Other `4xx` responses never retry. `error.toDict()`
returns the plain-object form used in flush results and dead letters.

## API summary

- Writes: `remember`, `appendTimeline`, `recordEvent`, `rememberGlobal`,
  `proposePromotion`, `createHandover`, `createStructuredHandover`
- Reads: `recall`, `searchMemory` (alias `search`; since 0.7.0
  `{mode: "hybrid"}` selects hybrid ranking with vector
  similarity under the server's active embedding model),
  `getProjectState` (alias `getState`), `getTimeline`, `getBriefing`,
  `verify`, `health`
- Administration: `registerAgent`, `listAgents`, `getAgent`,
  `updateAgent`, `issueKey`, `listKeys`, `rotateKey`, `revokeKey`
- Sessions: `session(projectId, options?)`, `resumeSession`,
  `createSession`, `getSession`, `endSession`, `heartbeat`,
  `getLatestHandover`, `getSessionHandover`, `listSessions`,
  `sweepSessions`, `resume`
- OAuth: `startAuthorization`, `buildAuthorizeUrl`, `generatePkcePair`,
  `codeChallengeFor`, `exchangeCode`, `refreshTokens`, `revokeToken`
- Spool: `flushSpool`, `pendingSpoolCount`
- Context & briefing: `context({query, tokenBudget, projectId, filters, debug})`
  assembles ranked whole-block context under a hard token budget with
  per-block provenance (debug adds exclusion reasons; ranking is
  identical either way); `briefing(projectId, {summary, llmApiKey, model})`
  returns the full briefing with the opt-in BYOK summary (key sent
  as `X-LLM-API-Key` for that call only, never stored)
- Graph: `graphNeighbours`, `graphPath`, `graphSubgraph`,
  `graphCommunities`, `graphImportance`, `editRelationship`,
  `proposeGraphEdge`, `listGraphApprovals`, `decideGraphApproval`
  (`approveGraphEdge`/`rejectGraphEdge`). Inferred edges surface only
  at confidence ≥ 0.75 and are never auto-promoted; approvals require
  a human promote principal. Graph writes never spool
- Webhooks: `createWebhook`, `listWebhooks`, `getWebhook`,
  `updateWebhook`, `deleteWebhook`, `rotateWebhookSecret`,
  `listWebhookDeliveries`, `redeliverWebhook`, `webhookEventTypes`
  manage subscriptions (creation is human-only server-side; the
  secret is shown once). Receiver side: `verifyWebhookSignature`
  (constant-time HMAC-SHA256 over `<timestamp>.<body>`, 5-minute
  replay window, dual-`v1` rotation grace) and `parseWebhookEvent`
  for typed payloads. Delivery is at-least-once — deduplicate on
  `event_id`. See `WEBHOOKS.md` in the [tymeline-format](https://github.com/tymeline-ai/tymeline-format) repository

Responses are returned as the server's raw JSON objects with unknown fields
preserved, so additive server changes do not break older SDKs.

## Tests

```sh
npm test
```

The suite uses `node:test` with injected fake fetches, plus a crash-survival
test that `SIGKILL`s a spooling subprocess. The live-server integration test
runs only when `TYMELINE_TEST_BASE_URL`, `TYMELINE_TEST_API_KEY` and
`TYMELINE_TEST_AGENT_ID` are set (optionally `TYMELINE_TEST_PROJECT_ID`).

## Compatibility

SDK `0.7.x` targets API `/v1`. See `VERSIONING.md` in the
[tymeline-format](https://github.com/tymeline-ai/tymeline-format) repository
for the versioning and deprecation policy.

## Licence

Apache License, Version 2.0. Copyright 2026 Mr Palmer.
See `LICENSE` and `NOTICE` in this package. The Tymeline
format/specification documents are CC-BY 4.0; the Tymeline name and
the "Tymeline-compatible" mark are reserved trademarks and are not
licensed.
