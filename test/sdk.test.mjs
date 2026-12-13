/**
 * Tymeline TypeScript SDK tests (node:test).
 *
 * Most tests inject fake fetch implementations; the integration test
 * at the end is gated on TYMELINE_TEST_BASE_URL and runs against a
 * real server.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  OAUTH_SCOPES,
  REDACTED,
  Spool,
  SpoolError,
  TymelineAuthError,
  TymelineHandoverValidationError,
  TymelineClient,
  TymelineNetworkError,
  TymelineNotFoundError,
  TymelinePermissionError,
  TymelineServerError,
  TymelineValidationError,
  WEBHOOK_EVENT_TYPES,
  buildAuthorizeUrl,
  parseWebhookEvent,
  verifyWebhookSignature,
  codeChallengeFor,
  exchangeCode,
  generatePkcePair,
  redactSecrets,
  refreshTokens,
  revokeToken,
  startAuthorization,
} from "../dist/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function tmpSpool() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tymeline-sdk-test-"));
  return path.join(dir, "spool.jsonl");
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function ack(id = "TYM-TEST0000000000000001") {
  return { tymeline_id: id, path: "Projects/P/Timeline/x.md", duplicate: false };
}

/** A fetch fake whose behaviour can be swapped mid-test. */
function switchableFetch() {
  const calls = [];
  let handler = async () => jsonResponse(201, ack());
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return {
    calls,
    fetchFn,
    setHandler(fn) {
      handler = fn;
    },
  };
}

function offline() {
  throw new TypeError("fetch failed");
}

function eventTitles(calls) {
  return calls
    .filter((c) => c.url.endsWith("/v1/events"))
    .map((c) => JSON.parse(c.init.body).title);
}

describe("Tymeline TypeScript SDK", () => {
  test("retries on 429 then succeeds, reusing the idempotency key", async () => {
    const fake = switchableFetch();
    let attempt = 0;
    fake.setHandler(async () => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse(
          429,
          { code: 429, message: "rate limit exceeded", request_id: "req-429" },
          { "ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1) },
        );
      }
      return jsonResponse(201, ack());
    });
    const client = new TymelineClient({
      apiKey: "tym_testkey",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    const result = await client.remember({
      projectId: "P",
      type: "timeline_event",
      title: "Retry me",
      sections: { Action: "retry test" },
    });
    assert.equal(result.tymeline_id, ack().tymeline_id);
    assert.equal(fake.calls.length, 2);
    const keys = fake.calls.map((c) => c.init.headers["Idempotency-Key"]);
    assert.ok(keys[0].startsWith("agent-test:"));
    assert.equal(keys[0], keys[1]);
    assert.equal(fake.calls[0].init.headers["X-API-Key"], "tym_testkey");
    assert.equal(
      fake.calls[0].init.headers["User-Agent"],
      "tymeline-sdk-typescript/0.7.1",
    );
  });

  test("does not retry 422 and surfaces a typed error with request id", async () => {
    const fake = switchableFetch();
    fake.setHandler(async () =>
      jsonResponse(422, {
        code: 422,
        message: "section too large or not text: Action",
        request_id: "req-422-abc",
      }),
    );
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    await assert.rejects(
      client.remember({
        projectId: "P",
        type: "timeline_event",
        sections: { Action: "x" },
      }),
      (error) => {
        assert.ok(error instanceof TymelineValidationError);
        assert.equal(error.status, 422);
        assert.equal(error.code, 422);
        assert.equal(error.requestId, "req-422-abc");
        return true;
      },
    );
    assert.equal(fake.calls.length, 1);
  });

  test("maps 401/403/404/500 onto typed errors", async () => {
    const cases = [
      [401, TymelineAuthError],
      [403, TymelinePermissionError],
      [404, TymelineNotFoundError],
      [413, TymelineValidationError],
      [500, TymelineServerError],
    ];
    for (const [status, ErrorClass] of cases) {
      const fake = switchableFetch();
      fake.setHandler(async () =>
        jsonResponse(status, {
          code: status,
          message: `error ${status}`,
          request_id: `req-${status}`,
        }),
      );
      const client = new TymelineClient({
        apiKey: "k",
        agentId: "agent-test",
        spoolPath: false,
        maxRetries: 0,
        fetchFn: fake.fetchFn,
      });
      await assert.rejects(client.recall("TYM-MISSING"), (error) => {
        assert.ok(
          error instanceof ErrorClass,
          `expected ${ErrorClass.name} for ${status}, got ${error?.name}`,
        );
        assert.equal(error.status, status);
        assert.equal(error.requestId, `req-${status}`);
        return true;
      });
    }
  });

  test("times out slow requests as network errors", async () => {
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      maxRetries: 0,
      timeoutMs: 50,
      fetchFn: () => new Promise(() => {}),
    });
    await assert.rejects(client.health(), TymelineNetworkError);
  });

  test("redacts secrets from the request body", async () => {
    const fake = switchableFetch();
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
    await client.remember({
      projectId: "P",
      type: "timeline_event",
      title: `Deploy with ${secret}`,
      sections: {
        Action: `used api_key=${secret} and Bearer abcdefghijklmnopqrstuv`,
        Reason: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 was pasted",
      },
    });
    const body = fake.calls[0].init.body;
    assert.ok(!body.includes(secret), "OpenAI-style secret leaked");
    assert.ok(!body.includes("ghp_"), "GitHub token leaked");
    assert.ok(!body.includes("abcdefghijklmnopqrstuv"), "bearer leaked");
    assert.ok(body.includes(REDACTED));
    assert.equal(redactSecrets(`x ${secret} y`), `x ${REDACTED} y`);
    // Parity with the Python pattern set.
    const googleKey = `AIza${"a".repeat(35)}`;
    assert.equal(redactSecrets(googleKey), REDACTED);
    assert.equal(redactSecrets("gho_abcdefghijklmnopqrstuvwxyz0123"), REDACTED);
    assert.equal(redactSecrets("pwd=hunter2"), REDACTED);
    assert.equal(
      redactSecrets("client_secret: abcdefghijklmnop"),
      REDACTED,
    );
  });

  test("exclusion patterns filter writes without any fetch call", async () => {
    const fake = switchableFetch();
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      excludePatterns: ["TOPSECRET", /internal-only/],
      fetchFn: fake.fetchFn,
    });
    const result = await client.remember({
      projectId: "P",
      type: "timeline_event",
      sections: { Action: "this is TOPSECRET material" },
    });
    assert.deepEqual(result, { filtered: true });
    assert.equal(fake.calls.length, 0);
  });

  test("spool claim lock: stale claim is stolen, lock released after append", () => {
    const spoolPath = tmpSpool();
    const spool = new Spool(spoolPath);
    const first = spool.append("event", { n: 1 }, "lock-1");
    assert.equal(first.seq, 1);
    assert.equal(fs.existsSync(spool.lockPath), false, "lock released");
    // Simulate a claim abandoned by a dead process (old mtime).
    fs.writeFileSync(spool.lockPath, "999999\n");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(spool.lockPath, past, past);
    const second = spool.append("event", { n: 2 }, "lock-2");
    assert.equal(second.seq, 2);
    assert.equal(fs.existsSync(spool.lockPath), false, "stolen lock released");
  });

  test("offline writes spool at 0600 without secrets, then replay in order", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(offline);
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    const secret = "sk-live-abcdefghijklmnopqrstuvwxyz0123456789";
    const titles = ["first", "second", "third"];
    for (const title of titles) {
      const result = await client.remember({
        projectId: "P",
        type: "timeline_event",
        title,
        sections: { Action: `did ${title} with ${secret}` },
      });
      assert.equal(result.spooled, true);
      assert.ok(result.spool_id);
      assert.ok(result.idempotency_key.startsWith("agent-test:"));
    }
    assert.equal(client.pendingSpoolCount(), 3);
    if (process.platform !== "win32") {
      // POSIX mode bits; Windows filesystems do not carry them.
      const mode = fs.statSync(spoolPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    const spoolBytes = fs.readFileSync(spoolPath, "utf8");
    assert.ok(!spoolBytes.includes(secret), "secret written to spool");
    assert.ok(spoolBytes.includes(REDACTED));

    fake.setHandler(async () => jsonResponse(201, ack()));
    fake.calls.length = 0;
    const flushed = await client.flushSpool();
    assert.equal(flushed.replayed, 3);
    assert.equal(flushed.dead_lettered, 0);
    assert.equal(flushed.remaining, 0);
    assert.deepEqual(eventTitles(fake.calls), titles);
    assert.equal(client.pendingSpoolCount(), 0);

    const second = await client.flushSpool();
    assert.equal(second.replayed, 0);
    assert.equal(second.remaining, 0);
  });

  test("flush stops on retryable failure leaving entries queued", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(offline);
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    await client.remember({
      projectId: "P",
      type: "timeline_event",
      title: "queued",
      sections: { Action: "x" },
    });
    const flushed = await client.flushSpool();
    assert.equal(flushed.replayed, 0);
    assert.equal(flushed.remaining, 1);
    assert.equal(flushed.results[0].status, "pending");
    assert.equal(
      flushed.results[0].error.error_type,
      "TymelineNetworkError",
    );
    assert.equal(flushed.results[0].error.code, "network_error");
    assert.equal(client.pendingSpoolCount(), 1);
  });

  test("permanent 4xx on replay dead-letters the entry", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(offline);
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    await client.remember({
      projectId: "P",
      type: "timeline_event",
      title: "doomed",
      sections: { Action: "x" },
    });
    fake.setHandler(async () =>
      jsonResponse(422, {
        code: 422,
        message: "invalid record",
        request_id: "req-dead",
      }),
    );
    const flushed = await client.flushSpool();
    assert.equal(flushed.replayed, 0);
    assert.equal(flushed.dead_lettered, 1);
    assert.equal(flushed.remaining, 0);
    assert.equal(flushed.results[0].status, "dead");
    assert.equal(
      flushed.results[0].error.error_type,
      "TymelineValidationError",
    );
    const dead = fs.readFileSync(`${spoolPath}.dead.jsonl`, "utf8");
    const record = JSON.parse(dead.trim().split("\n")[0]);
    assert.equal(record.entry.kind, "event");
    assert.equal(record.entry.payload.title, "doomed");
    assert.equal(record.error.status, 422);
    assert.ok(record.dead_at);
  });

  test("spoolPath false makes offline writes throw network errors", async () => {
    const fake = switchableFetch();
    fake.setHandler(offline);
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    await assert.rejects(
      client.remember({
        projectId: "P",
        type: "timeline_event",
        sections: { Action: "x" },
      }),
      TymelineNetworkError,
    );
  });

  test("encrypted spool hides plaintext and replays after decryption", async () => {
    const spoolPath = tmpSpool();
    process.env.TYMELINE_SPOOL_KEY = Buffer.alloc(32, 7).toString("base64");
    try {
      const fake = switchableFetch();
      fake.setHandler(offline);
      const client = new TymelineClient({
        apiKey: "k",
        agentId: "agent-test",
        spoolPath,
        maxRetries: 0,
        fetchFn: fake.fetchFn,
      });
      const result = await client.remember({
        projectId: "SecretProjectX",
        type: "timeline_event",
        title: "encrypted write",
        sections: { Action: "sensitive project work" },
      });
      assert.equal(result.spooled, true);
      const bytes = fs.readFileSync(spoolPath, "utf8");
      assert.ok(!bytes.includes("SecretProjectX"), "project id in plaintext");
      assert.ok(!bytes.includes("encrypted write"), "title in plaintext");
      assert.ok(bytes.includes('"enc":1'));

      fake.setHandler(async () => jsonResponse(201, ack()));
      fake.calls.length = 0;
      const flushed = await client.flushSpool();
      assert.equal(flushed.replayed, 1);
      const body = JSON.parse(fake.calls[0].init.body);
      assert.equal(body.project_id, "SecretProjectX");
      assert.equal(body.title, "encrypted write");
    } finally {
      delete process.env.TYMELINE_SPOOL_KEY;
    }
  });

  test("invalid spool key fails closed at construction", () => {
    process.env.TYMELINE_SPOOL_KEY = "not-a-valid-key";
    try {
      assert.throws(
        () =>
          new TymelineClient({
            apiKey: "k",
            agentId: "agent-test",
            spoolPath: tmpSpool(),
          }),
        SpoolError,
      );
    } finally {
      delete process.env.TYMELINE_SPOOL_KEY;
    }
  });

  test("rememberGlobal records then proposes a promotion", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.endsWith("/v1/events")) return jsonResponse(201, ack("TYM-G1"));
      if (url.endsWith("/v1/promotions"))
        return jsonResponse(201, { id: "APR-1", status: "pending" });
      return jsonResponse(404, { code: 404, message: "nope", request_id: "r" });
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    const result = await client.rememberGlobal("P", "Global fact", {
      Action: "learned something cross-project",
    }, { reason: "useful everywhere" });
    assert.equal(result.event.tymeline_id, "TYM-G1");
    assert.equal(result.promotion.id, "APR-1");
    const eventBody = JSON.parse(fake.calls[0].init.body);
    assert.equal(eventBody.sensitivity, "sensitive");
    const promotionBody = JSON.parse(fake.calls[1].init.body);
    assert.deepEqual(promotionBody.source_ids, ["TYM-G1"]);
    assert.equal(promotionBody.target_file, "CROSS_PROJECT_MEMORY.md");
    assert.equal(promotionBody.reason, "useful everywhere");
  });

  test("offline rememberGlobal spools as one unit and replays both steps", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(offline);
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    const result = await client.rememberGlobal("P", "Offline global", {
      Action: "captured offline",
    }, { reason: "later" });
    assert.equal(result.spooled, true);
    assert.equal(result.event, null);
    assert.equal(result.promotion, null);

    fake.setHandler(async (url) => {
      if (url.endsWith("/v1/events")) return jsonResponse(201, ack("TYM-G2"));
      if (url.endsWith("/v1/promotions"))
        return jsonResponse(201, { id: "APR-2", status: "pending" });
      return jsonResponse(404, { code: 404, message: "nope", request_id: "r" });
    });
    fake.calls.length = 0;
    const flushed = await client.flushSpool();
    assert.equal(flushed.replayed, 1);
    assert.equal(flushed.results[0].kind, "remember_global");
    assert.equal(flushed.results[0].tymeline_id, "TYM-G2");
    assert.equal(fake.calls.length, 2);
    const promotionBody = JSON.parse(fake.calls[1].init.body);
    assert.deepEqual(promotionBody.source_ids, ["TYM-G2"]);
  });

  test("search and timeline map filters to query parameters", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.includes("/v1/search"))
        return jsonResponse(200, { results: [] });
      return jsonResponse(200, { items: [], next_cursor: null });
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    await client.searchMemory("hello world", {
      projectId: "P1",
      limit: 5,
      includeArchived: true,
      mode: "hybrid",
    });
    const searchUrl = new URL(fake.calls[0].url);
    assert.equal(searchUrl.pathname, "/v1/search");
    assert.equal(searchUrl.searchParams.get("q"), "hello world");
    assert.equal(searchUrl.searchParams.get("project_id"), "P1");
    assert.equal(searchUrl.searchParams.get("limit"), "5");
    assert.equal(searchUrl.searchParams.get("include_archived"), "true");
    assert.equal(searchUrl.searchParams.get("mode"), "hybrid");

    await client.getTimeline("P1", { type: "decision", limit: 10 });
    const timelineUrl = new URL(fake.calls[1].url);
    assert.equal(timelineUrl.pathname, "/v1/projects/P1/timeline");
    assert.equal(timelineUrl.searchParams.get("type"), "decision");
    assert.equal(timelineUrl.searchParams.get("limit"), "10");
  });

  test("session adopts a server-issued id, emits hooks, ends and hands over", async () => {
    const fake = switchableFetch();
    let eventSeq = 0;
    fake.setHandler(async (url) => {
      if (url.endsWith("/v1/projects/P/briefing"))
        return jsonResponse(200, {
          project_id: "P",
          generated_from: "manifest-ts",
          continuity: {
            latest_handover: null,
            orphaned_sessions: [],
            active_sessions: [],
            conflicts: [],
          },
        });
      if (url.endsWith("/v1/sessions"))
        return jsonResponse(201, {
          session_id: "SES-SERVER-7",
          principal_id: "agent-test",
          project_id: "P",
          created_at: "2026-12-07T00:00:00Z",
          status: "active",
          briefing_manifest_sha256: "manifest-ts",
        });
      if (url.endsWith("/v1/sessions/SES-SERVER-7/heartbeat"))
        return jsonResponse(200, {
          session_id: "SES-SERVER-7",
          status: "active",
          last_seen: "2026-12-07T00:01:00Z",
        });
      if (url.endsWith("/v1/sessions/SES-SERVER-7/handover"))
        return jsonResponse(201, {
          handover_id: "TYM-HANDOVER-7",
          partial: false,
          duplicate: false,
          continues: [],
          session: { session_id: "SES-SERVER-7", status: "ended" },
        });
      if (url.endsWith("/v1/events")) {
        eventSeq += 1;
        return jsonResponse(201, ack(`TYM-E${eventSeq}`));
      }
      return jsonResponse(404, { code: 404, message: "nope", request_id: "r" });
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    const session = client.session("P", { heartbeatIntervalMs: 15 });
    assert.match(session.sessionId, /^SES-[0-9A-F]{20}$/); // local until start
    const startEvent = await session.start();
    assert.equal(startEvent, null); // server boundary is canonical
    assert.equal(session.serverIssued, true);
    assert.equal(session.sessionId, "SES-SERVER-7");
    assert.equal(session.briefingManifestSha256, "manifest-ts");
    await session.actionCompleted("Did a thing", { Action: "thing done" }, {
      outstanding: "follow up tomorrow",
    });
    await session.decisionMade("Chose the approach", {
      Decisions: "approach A",
    });
    await session.taskStateChange("Task moved", { Action: "moved" }, {
      status: "started",
    });
    session.noteBlocker("Waiting on review");
    await new Promise((resolve) => setTimeout(resolve, 45));
    const endResult = await session.end();
    assert.equal(endResult.event, null);
    assert.equal(endResult.serverSession.status, "ended");
    assert.equal(endResult.handoverError, null);
    assert.equal(session.endSessionError, null);
    assert.ok(session.heartbeatCount >= 1, "heartbeat timer fired");

    const nonHeartbeat = fake.calls.filter(
      (c) => !c.url.endsWith("/heartbeat"),
    );
    // briefing, create, 3 work events, structured handover
    assert.equal(nonHeartbeat.length, 6);
    assert.ok(nonHeartbeat[0].url.endsWith("/v1/projects/P/briefing"));
    assert.ok(nonHeartbeat[1].url.endsWith("/v1/sessions"));
    assert.deepEqual(JSON.parse(nonHeartbeat[1].init.body), {
      project_id: "P",
      briefing_manifest_sha256: "manifest-ts",
    });
    const bodies = nonHeartbeat.map((c) =>
      c.init.body ? JSON.parse(c.init.body) : {},
    );
    for (const body of bodies.slice(2, 5)) {
      assert.equal(body.session_id, "SES-SERVER-7");
    }
    assert.equal(bodies[2].type, "timeline_event");
    assert.equal(bodies[3].type, "decision");
    assert.equal(bodies[4].type, "task");
    assert.equal(bodies[4].status, "started");
    assert.ok(
      nonHeartbeat[5].url.endsWith("/v1/sessions/SES-SERVER-7/handover"),
    );
    assert.deepEqual(bodies[5].completed, ["TYM-E1", "TYM-E2"]);
    assert.deepEqual(bodies[5].decisions, ["TYM-E2"]);
    assert.deepEqual(bodies[5].in_progress, [
      { task_id: "TYM-E3", status: "started" },
    ]);
    assert.deepEqual(bodies[5].outstanding, ["follow up tomorrow"]);
    assert.deepEqual(bodies[5].blockers, ["Waiting on review"]);
    assert.ok(bodies[5].next_agent_instructions.includes("follow up tomorrow"));

    // asyncDispose ends a fresh session exactly once (no work events).
    fake.calls.length = 0;
    const second = client.session("P", { heartbeatIntervalMs: 0 });
    await second.start();
    await second[Symbol.asyncDispose]();
    assert.equal(fake.calls.length, 3);
    assert.ok(fake.calls[2].url.endsWith("/v1/sessions/SES-SERVER-7/handover"));
  });

  test("session falls back to a local id when the server has no sessions endpoint", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.endsWith("/v1/events")) return jsonResponse(201, ack());
      if (url.endsWith("/handover"))
        return jsonResponse(200, { handover: "written" });
      return jsonResponse(404, { code: 404, message: "nope", request_id: "r" });
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    const session = client.session("P");
    await session.start();
    assert.equal(session.serverIssued, false);
    assert.match(session.sessionId, /^SES-[0-9A-F]{20}$/);
    await session.end();
    assert.ok(!fake.calls.some((c) => c.url.endsWith("/end")));
    assert.equal(session.spooled.length, 0);
  });

  test("rememberGlobal spools only the promotion when the event lands", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.endsWith("/v1/events")) return jsonResponse(201, ack("TYM-G3"));
      return jsonResponse(503, {
        code: 503,
        message: "unavailable",
        request_id: "req-503",
      });
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    const result = await client.rememberGlobal("P", "Half delivered", {
      Action: "event lands, promotion spools",
    }, { reason: "parity" });
    assert.equal(result.event.tymeline_id, "TYM-G3");
    assert.equal(result.promotion, null);
    assert.equal(result.spooled, true);
    assert.ok(result.spool_id);
    assert.equal(client.pendingSpoolCount(), 1);
  });

  test("session tracks spooled writes while offline", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(offline);
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    const session = client.session("P");
    await session.start();
    await session.actionCompleted("Offline work", { Action: "done offline" });
    await session.end();
    // Session issuance failed offline, so the local fallback applies and
    // the start event, action, end event and handover spool as before.
    assert.equal(session.serverIssued, false);
    assert.equal(session.spooled.length, 4);
    assert.equal(client.pendingSpoolCount(), 4);
  });

  test("reads Python-format spool entries, including combined-tag encryption", async () => {
    const { createCipheriv, randomBytes } = await import("node:crypto");
    const spoolPath = tmpSpool();
    const key = Buffer.alloc(32, 9);
    const eventBody = {
      project_id: "P",
      agent_id: "agent-test",
      title: "from-python",
      sections: { Action: "written by the Python SDK" },
      session_id: null,
      type: "timeline_event",
      status: "completed",
      sensitivity: "normal",
      relationships: {},
      tags: [],
      timestamp: null,
    };
    const plainEntry = {
      spool_id: "a".repeat(32),
      seq: 1,
      enqueued_at: "2026-12-07T12:00:00Z",
      kind: "event",
      payload: { ...eventBody, title: "python-plain" },
      idempotency_key: "agent-test:py1",
    };
    const encEntry = {
      spool_id: "b".repeat(32),
      seq: 2,
      enqueued_at: "2026-12-07T12:00:01Z",
      kind: "event",
      payload: eventBody,
      idempotency_key: "agent-test:py2",
    };
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const ct = Buffer.concat([
      cipher.update(JSON.stringify(encEntry), "utf8"),
      cipher.final(),
      cipher.getAuthTag(), // Python AESGCM appends the tag; no tag field
    ]);
    const encLine = JSON.stringify({
      enc: 1,
      nonce: nonce.toString("base64"),
      ct: ct.toString("base64"),
    });
    fs.writeFileSync(
      spoolPath,
      `${JSON.stringify(plainEntry)}\n${encLine}\n`,
      { mode: 0o600 },
    );
    process.env.TYMELINE_SPOOL_KEY = key.toString("base64");
    try {
      const fake = switchableFetch();
      fake.setHandler(async () => jsonResponse(201, ack()));
      const client = new TymelineClient({
        apiKey: "k",
        agentId: "agent-test",
        spoolPath,
        maxRetries: 0,
        fetchFn: fake.fetchFn,
      });
      const flushed = await client.flushSpool();
      assert.equal(flushed.replayed, 2);
      assert.deepEqual(eventTitles(fake.calls), ["python-plain", "from-python"]);
    } finally {
      delete process.env.TYMELINE_SPOOL_KEY;
    }
  });

  test("spooled writes survive SIGKILL and replay in order", async () => {
    const spoolPath = tmpSpool();
    const writer = path.join(HERE, "spool_writer.mjs");
    const child = spawn(
      process.execPath,
      [writer, spoolPath, "http://127.0.0.1:9"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`writer did not spool in time: ${stderr}`)),
          20000,
        );
        child.stdout.on("data", (chunk) => {
          if (String(chunk).includes("SPOOLED")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`writer exited early (${code}): ${stderr}`));
        });
      });
    } finally {
      child.kill("SIGKILL");
    }
    await new Promise((resolve) => child.on("exit", resolve));

    const fake = switchableFetch();
    fake.setHandler(async () => jsonResponse(201, ack()));
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    assert.equal(client.pendingSpoolCount(), 3);
    const flushed = await client.flushSpool();
    assert.equal(flushed.replayed, 3);
    assert.equal(flushed.remaining, 0);
    assert.deepEqual(eventTitles(fake.calls), [
      "writer-1",
      "writer-2",
      "writer-3",
    ]);
    assert.equal(client.pendingSpoolCount(), 0);
  });

  // -- token auth, OAuth, administration, server sessions -------------

  test("accessToken uses a Bearer header and no X-API-Key", async () => {
    const fake = switchableFetch();
    fake.setHandler(async () => jsonResponse(200, { status: "ok" }));
    const client = new TymelineClient({
      accessToken: "oauth-token-1",
      agentId: "founder",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    await client.health();
    assert.equal(
      fake.calls[0].init.headers.Authorization,
      "Bearer oauth-token-1",
    );
    assert.equal(fake.calls[0].init.headers["X-API-Key"], undefined);
  });

  test("constructor requires exactly one credential", () => {
    assert.throws(
      () => new TymelineClient({ agentId: "a", spoolPath: false }),
      TypeError,
    );
    assert.throws(
      () =>
        new TymelineClient({
          apiKey: "k",
          accessToken: "t",
          agentId: "a",
          spoolPath: false,
        }),
      TypeError,
    );
    assert.throws(
      () =>
        new TymelineClient({
          tokenProvider: "not-a-function",
          agentId: "a",
          spoolPath: false,
        }),
      TypeError,
    );
  });

  test("tokenProvider is awaited per request", async () => {
    const fake = switchableFetch();
    fake.setHandler(async () => jsonResponse(200, { status: "ok" }));
    const tokens = ["token-a", "token-b"];
    const client = new TymelineClient({
      tokenProvider: async () => tokens.shift(),
      agentId: "founder",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    await client.health();
    await client.health();
    assert.deepEqual(
      fake.calls.map((c) => c.init.headers.Authorization),
      ["Bearer token-a", "Bearer token-b"],
    );
  });

  test("401 refresh via tokenRefresher retries once with the new token", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url, init) => {
      if (init.headers.Authorization === "Bearer fresh")
        return jsonResponse(200, { status: "ok" });
      return jsonResponse(401, {
        code: 401,
        message: "stale token",
        request_id: "req-401",
      });
    });
    let refreshes = 0;
    const persisted = [];
    const client = new TymelineClient({
      accessToken: "stale",
      tokenRefresher: async () => {
        refreshes += 1;
        return {
          access_token: "fresh",
          refresh_token: "refresh-2",
          token_type: "Bearer",
          expires_in: 3600,
        };
      },
      onTokenRefresh: (tokens) => persisted.push(tokens),
      agentId: "founder",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    assert.equal((await client.health()).status, "ok");
    assert.equal(refreshes, 1);
    assert.equal(persisted[0].refresh_token, "refresh-2");
    assert.deepEqual(
      fake.calls.map((c) => c.init.headers.Authorization),
      ["Bearer stale", "Bearer fresh"],
    );
    // The refreshed token sticks; no second refresh.
    await client.health();
    assert.equal(refreshes, 1);
    assert.equal(fake.calls.length, 3);
  });

  test("401 refresh via OAuth helper posts the refresh grant", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url, init) => {
      if (url.endsWith("/oauth/token")) {
        return jsonResponse(200, {
          access_token: "fresh",
          refresh_token: "refresh-2",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "read write",
        });
      }
      if (init.headers.Authorization === "Bearer fresh")
        return jsonResponse(200, { status: "ok" });
      return jsonResponse(401, {
        code: 401,
        message: "stale token",
        request_id: "req-401",
      });
    });
    const client = new TymelineClient({
      accessToken: "stale",
      refreshToken: "refresh-1",
      oauthClientId: "tymeline-cli",
      agentId: "founder",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    assert.equal((await client.health()).status, "ok");
    const tokenCall = fake.calls.find((c) => c.url.endsWith("/oauth/token"));
    assert.ok(tokenCall, "expected a token refresh call");
    assert.equal(
      tokenCall.init.headers["Content-Type"],
      "application/x-www-form-urlencoded",
    );
    const form = new URLSearchParams(tokenCall.init.body);
    assert.equal(form.get("grant_type"), "refresh_token");
    assert.equal(form.get("refresh_token"), "refresh-1");
    assert.equal(form.get("client_id"), "tymeline-cli");
  });

  test("failed refresh surfaces the original 401 without a retry", async () => {
    const fake = switchableFetch();
    fake.setHandler(async () =>
      jsonResponse(401, {
        code: 401,
        message: "stale token",
        request_id: "req-401",
      }),
    );
    const client = new TymelineClient({
      accessToken: "stale",
      tokenRefresher: async () => {
        throw new Error("refresh endpoint down");
      },
      agentId: "founder",
      spoolPath: false,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    await assert.rejects(client.health(), TymelineAuthError);
    assert.equal(fake.calls.length, 1);
  });

  test("PKCE helpers match the RFC 7636 vector and generate valid pairs", () => {
    assert.equal(
      codeChallengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    const pair = generatePkcePair();
    assert.match(pair.codeVerifier, /^[A-Za-z0-9\-._~]{43,128}$/);
    assert.equal(pair.codeChallenge, codeChallengeFor(pair.codeVerifier));
    assert.equal(pair.codeChallengeMethod, "S256");
    assert.notEqual(generatePkcePair().codeVerifier, pair.codeVerifier);
    assert.throws(() => codeChallengeFor("too-short"), TypeError);
    assert.ok(OAUTH_SCOPES.includes("promote-propose"));
  });

  test("authorise URL carries PKCE, scopes and state", () => {
    const pair = generatePkcePair();
    const url = new URL(
      buildAuthorizeUrl("http://127.0.0.1:8765/", {
        clientId: "tymeline-cli",
        redirectUri: "http://localhost:8766/callback",
        scopes: ["read", "write"],
        state: "state-1",
        codeChallenge: pair.codeChallenge,
      }),
    );
    assert.equal(url.pathname, "/oauth/authorize");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("client_id"), "tymeline-cli");
    assert.equal(
      url.searchParams.get("redirect_uri"),
      "http://localhost:8766/callback",
    );
    assert.equal(url.searchParams.get("scope"), "read write");
    assert.equal(url.searchParams.get("state"), "state-1");
    assert.equal(url.searchParams.get("code_challenge"), pair.codeChallenge);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.throws(
      () =>
        buildAuthorizeUrl("http://h", {
          clientId: "c",
          redirectUri: "http://r",
        }),
      TypeError,
    );

    const request = startAuthorization("http://127.0.0.1:8765", {
      clientId: "c",
      redirectUri: "http://r",
      scopes: "read promote",
    });
    const started = new URL(request.url);
    assert.equal(started.searchParams.get("state"), request.state);
    assert.equal(
      started.searchParams.get("code_challenge"),
      request.codeChallenge,
    );
    assert.equal(
      request.codeChallenge,
      codeChallengeFor(request.codeVerifier),
    );
  });

  test("OAuth token helpers post the documented forms", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.endsWith("/oauth/token"))
        return jsonResponse(200, {
          access_token: "a1",
          refresh_token: "r1",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "read",
        });
      return new Response(null, { status: 204 });
    });
    const tokens = await exchangeCode("http://127.0.0.1:8765", {
      code: "code-1",
      redirectUri: "http://r",
      clientId: "c",
      codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      fetchFn: fake.fetchFn,
    });
    assert.equal(tokens.access_token, "a1");
    let form = new URLSearchParams(fake.calls[0].init.body);
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("code"), "code-1");
    assert.equal(form.get("redirect_uri"), "http://r");
    assert.equal(form.get("client_id"), "c");
    assert.equal(
      form.get("code_verifier"),
      "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    );

    await refreshTokens("http://127.0.0.1:8765", {
      refreshToken: "r1",
      clientId: "c",
      fetchFn: fake.fetchFn,
    });
    form = new URLSearchParams(fake.calls[1].init.body);
    assert.equal(form.get("grant_type"), "refresh_token");
    assert.equal(form.get("refresh_token"), "r1");

    const revoked = await revokeToken("http://127.0.0.1:8765", {
      token: "a1",
      clientId: "c",
      fetchFn: fake.fetchFn,
    });
    assert.deepEqual(revoked, {});
    assert.ok(fake.calls[2].url.endsWith("/oauth/revoke"));
    form = new URLSearchParams(fake.calls[2].init.body);
    assert.equal(form.get("token"), "a1");
    assert.equal(form.get("client_id"), "c");
  });

  test("OAuth error bodies map onto typed errors", async () => {
    const fake = switchableFetch();
    fake.setHandler(async () =>
      jsonResponse(400, {
        error: "invalid_grant",
        error_description: "authorisation code expired",
      }),
    );
    await assert.rejects(
      exchangeCode("http://127.0.0.1:8765", {
        code: "x",
        redirectUri: "http://r",
        clientId: "c",
        codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        fetchFn: fake.fetchFn,
      }),
      (error) => {
        assert.ok(error instanceof TymelineValidationError);
        assert.equal(error.code, "invalid_grant");
        assert.ok(error.message.includes("expired"));
        return true;
      },
    );
  });

  test("administration helpers send the documented request shapes", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url, init) => {
      if (url.endsWith("/v1/agents") && init.method === "POST")
        return jsonResponse(201, { agent_id: "new-agent", kind: "agent" });
      if (url.endsWith("/v1/agents"))
        return jsonResponse(200, { agents: [{ agent_id: "a" }] });
      if (url.endsWith("/keys") && init.method === "POST")
        return jsonResponse(201, {
          key_id: "key-1",
          api_key: "tym_secret",
          scopes: ["read"],
          projects: null,
          created_at: "2026-12-07T00:00:00Z",
        });
      if (url.endsWith("/keys"))
        return jsonResponse(200, {
          keys: [
            {
              key_id: "key-1",
              scopes: ["read"],
              projects: null,
              created_at: "2026-12-07T00:00:00Z",
              last_used_at: null,
              status: "active",
            },
          ],
        });
      if (url.endsWith("/rotate"))
        return jsonResponse(200, { key_id: "key-2", api_key: "tym_new" });
      if (init.method === "DELETE")
        return jsonResponse(200, { revoked: true });
      return jsonResponse(200, { agent_id: "a", status: "active" });
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });

    const entry = await client.registerAgent({
      agentId: "new-agent",
      displayName: "Parser Bot",
      model: "m-1",
      provider: "acme",
      capabilities: ["code"],
      scopes: ["read", "write"],
      projectScopes: { demo: ["read"] },
    });
    assert.equal(entry.agent_id, "new-agent");
    assert.deepEqual(JSON.parse(fake.calls[0].init.body), {
      agent_id: "new-agent",
      kind: "agent",
      display_name: "Parser Bot",
      model: "m-1",
      provider: "acme",
      capabilities: ["code"],
      scopes: ["read", "write"],
      project_scopes: { demo: ["read"] },
    });

    await client.registerAgent({ agentId: "bare", kind: "human" });
    assert.deepEqual(JSON.parse(fake.calls[1].init.body), {
      agent_id: "bare",
      kind: "human",
    });

    assert.equal((await client.listAgents()).agents[0].agent_id, "a");
    await client.getAgent("agent/with slash");
    assert.ok(
      fake.calls.at(-1).url.endsWith("/v1/agents/agent%2Fwith%20slash"),
    );

    await client.updateAgent("a", {
      status: "disabled",
      scopes: [],
      displayName: "Renamed",
    });
    assert.equal(fake.calls.at(-1).init.method, "PATCH");
    assert.deepEqual(JSON.parse(fake.calls.at(-1).init.body), {
      status: "disabled",
      scopes: [],
      display_name: "Renamed",
    });
    await assert.rejects(client.updateAgent("a", {}), TypeError);

    const issued = await client.issueKey("a", {
      scopes: ["read", "promote-propose"],
      projects: ["demo"],
      label: "ci",
    });
    assert.equal(issued.api_key, "tym_secret");
    assert.deepEqual(JSON.parse(fake.calls.at(-1).init.body), {
      scopes: ["read", "promote-propose"],
      projects: ["demo"],
      label: "ci",
    });

    const keys = await client.listKeys("a");
    assert.equal(keys.keys[0].key_id, "key-1");
    assert.equal(keys.keys[0].api_key, undefined);

    const rotated = await client.rotateKey("a", "key-1", {
      graceSeconds: 300,
    });
    assert.equal(rotated.key_id, "key-2");
    assert.deepEqual(JSON.parse(fake.calls.at(-1).init.body), {
      grace_seconds: 300,
    });
    await client.rotateKey("a", "key-2");
    assert.deepEqual(JSON.parse(fake.calls.at(-1).init.body), {});

    assert.deepEqual(await client.revokeKey("a", "key-2"), {
      revoked: true,
    });
    assert.equal(fake.calls.at(-1).init.method, "DELETE");
    assert.ok(fake.calls.at(-1).url.endsWith("/v1/agents/a/keys/key-2"));
  });

  test("session endpoint helpers hit the documented paths", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.endsWith("/v1/sessions"))
        return jsonResponse(201, {
          session_id: "SES-SERVER-1",
          principal_id: "agent-test",
          project_id: "P",
          created_at: "2026-12-07T00:00:00Z",
          status: "active",
        });
      if (url.endsWith("/end"))
        return jsonResponse(200, {
          session_id: "SES-SERVER-1",
          status: "ended",
          ended_at: "2026-12-07T01:00:00Z",
        });
      return jsonResponse(200, {
        session_id: "SES-SERVER-1",
        status: "active",
      });
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    assert.equal((await client.createSession("P")).session_id, "SES-SERVER-1");
    assert.deepEqual(JSON.parse(fake.calls[0].init.body), {
      project_id: "P",
    });
    assert.equal((await client.getSession("SES-SERVER-1")).status, "active");
    assert.ok((await client.endSession("SES-SERVER-1")).ended_at);
    assert.deepEqual(
      fake.calls.map((c) => `${c.init.method} ${new URL(c.url).pathname}`),
      [
        "POST /v1/sessions",
        "GET /v1/sessions/SES-SERVER-1",
        "POST /v1/sessions/SES-SERVER-1/end",
      ],
    );
  });

  test("proposePromotion 403 (missing promote-propose) throws, never spools", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(async () =>
      jsonResponse(403, {
        code: 403,
        message: "promote-propose scope required",
        request_id: "r-scope",
      }),
    );
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    await assert.rejects(
      client.proposePromotion(["TYM-1"], undefined, "useful"),
      TymelinePermissionError,
    );
    assert.equal(client.pendingSpoolCount(), 0);
  });

  // -- session continuity ------------------------------------------

  test("structured handover 422 surfaces typed field lists", async () => {
    const fake = switchableFetch();
    fake.setHandler(async () =>
      jsonResponse(422, {
        code: 422,
        message: "missing required handover fields: outstanding",
        request_id: "req-h422",
        missing_fields: ["outstanding", "next_agent_instructions"],
        unknown_ids: ["TYM-UNKNOWN"],
        invalid_fields: [],
      }),
    );
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    await assert.rejects(
      client.createStructuredHandover("SES-1", {
        completed: ["TYM-UNKNOWN"],
      }),
      (error) => {
        assert.ok(error instanceof TymelineHandoverValidationError);
        assert.deepEqual(error.missingFields, [
          "outstanding",
          "next_agent_instructions",
        ]);
        assert.deepEqual(error.unknownIds, ["TYM-UNKNOWN"]);
        assert.equal(error.requestId, "req-h422");
        assert.deepEqual(error.toDict().missing_fields, error.missingFields);
        return true;
      },
    );
    const body = JSON.parse(fake.calls[0].init.body);
    assert.deepEqual(body.completed, ["TYM-UNKNOWN"]);
    assert.deepEqual(body.in_progress, []);
    assert.equal(body.next_agent_instructions, undefined);
  });

  test("handover validation failure falls back to plain end", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.endsWith("/briefing"))
        return jsonResponse(200, { generated_from: "m1", continuity: {} });
      if (url.endsWith("/v1/sessions"))
        return jsonResponse(201, { session_id: "SES-FB-1", status: "active" });
      if (url.endsWith("/handover"))
        return jsonResponse(422, {
          code: 422,
          message: "unknown record ids: TYM-BAD",
          request_id: "r-fb",
          missing_fields: [],
          unknown_ids: ["TYM-BAD"],
          invalid_fields: [],
        });
      if (url.endsWith("/end"))
        return jsonResponse(200, { session_id: "SES-FB-1", status: "ended" });
      return jsonResponse(201, ack());
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    const session = client.session("P", { heartbeatIntervalMs: 0 });
    await session.start();
    session.noteCompleted("TYM-BAD");
    const end = await session.end();
    assert.ok(end.handoverError instanceof TymelineHandoverValidationError);
    assert.deepEqual(end.handoverError.unknownIds, ["TYM-BAD"]);
    assert.equal(end.serverSession.status, "ended");
    assert.equal(session.endSessionError, null);
    const paths = fake.calls.map((c) => new URL(c.url).pathname);
    assert.ok(paths.indexOf("/v1/sessions/SES-FB-1/handover") <
      paths.indexOf("/v1/sessions/SES-FB-1/end"));
  });

  test("heartbeat failures are recorded, never thrown", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.endsWith("/briefing"))
        return jsonResponse(200, { generated_from: "m1", continuity: {} });
      if (url.endsWith("/v1/sessions"))
        return jsonResponse(201, { session_id: "SES-HB-1", status: "active" });
      if (url.endsWith("/heartbeat"))
        return jsonResponse(500, {
          code: 500,
          message: "heartbeat down",
          request_id: "r-hb",
        });
      if (url.endsWith("/handover"))
        return jsonResponse(201, {
          handover_id: "TYM-HB",
          session: { session_id: "SES-HB-1", status: "ended" },
        });
      return jsonResponse(201, ack());
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    const session = client.session("P", { heartbeatIntervalMs: 10 });
    await session.start();
    await new Promise((resolve) => setTimeout(resolve, 45));
    const end = await session.end();
    assert.equal(session.heartbeatCount, 0);
    assert.ok(session.heartbeatErrors.length >= 2);
    assert.equal(end.handover.handover_id, "TYM-HB");
  });

  test("resume labels partial handover content as inferred", async () => {
    const fake = switchableFetch();
    fake.setHandler(async (url) => {
      if (url.endsWith("/briefing"))
        return jsonResponse(200, {
          generated_from: "m2",
          continuity: {
            latest_handover: {
              id: "TYM-PARTIAL",
              partial: true,
              agent_id: "agent-a",
              session_id: "SES-A",
              outstanding: ["Finish the exporter"],
              next_agent_instructions: "None recorded — inferred.",
              blockers: [],
              corrections: [],
            },
            orphaned_sessions: [{ session_id: "SES-A", status: "closed-partial" }],
            active_sessions: [],
            conflicts: [],
          },
        });
      if (url.endsWith("/handover/latest"))
        return jsonResponse(200, {
          handover_id: "TYM-PARTIAL",
          partial: true,
          outstanding: ["Finish the exporter"],
          next_agent_instructions: "None recorded — inferred.",
          in_progress: [{ task_id: "TYM-T1", status: "started" }],
          completed: [],
          decisions: [],
          blockers: [],
          failed_approaches: [],
          corrections: [],
        });
      if (url.endsWith("/v1/sessions"))
        return jsonResponse(201, { session_id: "SES-B", status: "active" });
      if (url.endsWith("/handover"))
        return jsonResponse(201, {
          handover_id: "TYM-HB2",
          session: { session_id: "SES-B", status: "ended" },
        });
      return jsonResponse(201, ack());
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    const resume = await client.resume("P");
    assert.equal(resume.partialWarning, true);
    assert.equal(resume.outstandingInferred, true);
    assert.deepEqual(resume.outstanding, ["Finish the exporter"]);
    assert.equal(resume.inProgress[0].taskId, "TYM-T1");
    assert.equal(resume.orphanedSessions[0].session_id, "SES-A");

    const session = client.resumeSession("P", { heartbeatIntervalMs: 0 });
    await session.start();
    assert.equal(session.partialWarning, true);
    assert.deepEqual(session.inheritedOutstanding, ["Finish the exporter"]);
    await session.end();
  });

  test("offline session spools structured handover and adopts boundaries on replay", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(offline);
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    const session = client.session("P", { heartbeatIntervalMs: 0 });
    await session.start();
    await session.actionCompleted("Offline work", { Action: "done offline" }, {
      outstanding: "Offline follow-up",
    });
    await session.end();
    assert.equal(session.serverIssued, false);
    assert.equal(client.pendingSpoolCount(), 4);
    const entries = fs
      .readFileSync(spoolPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(entries.map((e) => e.kind), [
      "event",
      "event",
      "event",
      "handover",
    ]);
    assert.deepEqual(entries[3].payload.structured.outstanding, [
      "Offline follow-up",
    ]);
    assert.ok(
      entries[3].payload.structured.completed[0].startsWith("SPOOLREF:"),
      "offline handover references the spooled write",
    );

    // Reconnect: boundaries adopted, spool ref resolved, handover lands.
    let seq = 0;
    fake.setHandler(async (url, init) => {
      if (url.endsWith("/v1/events")) {
        seq += 1;
        const body = JSON.parse(init.body);
        const adopted =
          body.title === "Session started" || body.title === "Session ended";
        return jsonResponse(201, {
          ...ack(`TYM-R${seq}`),
          ...(adopted ? { boundary_adopted: true } : {}),
        });
      }
      if (url.endsWith("/handover")) {
        const body = JSON.parse(init.body);
        assert.deepEqual(body.completed, ["TYM-R2"]);
        return jsonResponse(201, {
          handover_id: "TYM-HR",
          partial: false,
          session: { session_id: session.sessionId, status: "ended" },
        });
      }
      return jsonResponse(404, { code: 404, message: "nope", request_id: "r" });
    });
    const summary = await session.flushSpool();
    assert.equal(summary.replayed, 4);
    assert.equal(summary.adopted_sessions.length, 2);
    assert.equal(session.canonicalBoundaries.start, "TYM-R1");
    assert.equal(session.canonicalBoundaries.end, "TYM-R3");
  });

  test("replay correction supersedes the partial handover", async () => {
    const spoolPath = tmpSpool();
    const fake = switchableFetch();
    fake.setHandler(offline);
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath,
      maxRetries: 0,
      fetchFn: fake.fetchFn,
    });
    await client.remember({
      projectId: "P",
      type: "timeline_event",
      title: "Late work",
      sessionId: "SES-LATE-1",
      sections: { Action: "late", "Outstanding actions": "Late item" },
    });
    fake.setHandler(async (url, init) => {
      if (url.endsWith("/v1/events"))
        return jsonResponse(201, {
          ...ack("TYM-LATE"),
          correction_id: "TYM-CORR-1",
        });
      if (url.endsWith("/v1/sessions/SES-LATE-1/handover") && init.method === "GET")
        return jsonResponse(200, {
          handover_id: "TYM-PARTIAL-1",
          partial: true,
          completed: [],
          in_progress: [],
          decisions: [],
          blockers: [],
          outstanding: ["Earlier item"],
          failed_approaches: [],
        });
      if (url.endsWith("/v1/sessions/SES-LATE-1/handover")) {
        const body = JSON.parse(init.body);
        assert.deepEqual(body.completed, ["TYM-LATE"]);
        assert.ok(body.outstanding.includes("Late item"));
        assert.ok(body.next_agent_instructions.includes("TYM-PARTIAL-1"));
        return jsonResponse(201, {
          handover_id: "TYM-FULL-1",
          partial: false,
          supersedes: ["TYM-PARTIAL-1"],
        });
      }
      return jsonResponse(404, { code: 404, message: "nope", request_id: "r" });
    });
    const summary = await client.flushSpool();
    assert.equal(summary.results[0].correction_id, "TYM-CORR-1");
    assert.equal(summary.results[0].superseding_handover_id, "TYM-FULL-1");
    assert.equal(summary.superseding_handovers.length, 1);
    assert.deepEqual(summary.superseding_handovers[0].supersedes, [
      "TYM-PARTIAL-1",
    ]);
    assert.equal(summary.corrections[0].correction_ids[0], "TYM-CORR-1");
  });

  test("continuity endpoint helpers hit the documented paths", async () => {
    const fake = switchableFetch();
    fake.setHandler(async () => jsonResponse(200, { ok: true }));
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    await client.createSession("P", { briefingManifestSha256: "abc123" });
    assert.deepEqual(JSON.parse(fake.calls[0].init.body), {
      project_id: "P",
      briefing_manifest_sha256: "abc123",
    });
    await client.heartbeat("SES-1");
    await client.getLatestHandover("P");
    await client.getSessionHandover("SES-1");
    await client.listSessions("P", "active");
    await client.sweepSessions("P");
    assert.deepEqual(
      fake.calls.map((c) => `${c.init.method} ${new URL(c.url).pathname}`),
      [
        "POST /v1/sessions",
        "POST /v1/sessions/SES-1/heartbeat",
        "GET /v1/projects/P/handover/latest",
        "GET /v1/sessions/SES-1/handover",
        "GET /v1/projects/P/sessions",
        "POST /v1/sessions/sweep",
      ],
    );
    assert.equal(
      new URL(fake.calls[4].url).searchParams.get("state"),
      "active",
    );
  });

  test("webhook signature verification", async () => {
    const { createHmac } = await import("node:crypto");
    const secret = "whsec_" + "cd".repeat(32);
    const body = JSON.stringify({
      event_id: "EVT-01J",
      type: "record.created",
      timestamp: "2026-12-07T16:00:00Z",
      project_id: "demo",
      data: { tymeline_id: "TYM-01J" },
    });
    const ts = 1800000000;
    const sign = (sec, text, t, prev) => {
      const v1 = (s) =>
        createHmac("sha256", s).update(`${t}.`).update(text).digest("hex");
      return prev ? `t=${t},v1=${v1(sec)},v1=${v1(prev)}` : `t=${t},v1=${v1(sec)}`;
    };
    const header = sign(secret, body, ts);
    assert.equal(verifyWebhookSignature(secret, body, header, 300, ts + 60), true);
    assert.equal(
      verifyWebhookSignature(secret, Buffer.from(body), header, 300, ts + 60),
      true,
    );
    // Tampered body / wrong secret / malformed header fail.
    assert.equal(
      verifyWebhookSignature(secret, body.replace("TYM-01J", "TYM-99Z"), header, 300, ts),
      false,
    );
    assert.equal(verifyWebhookSignature("whsec_wrong", body, header, 300, ts), false);
    assert.equal(verifyWebhookSignature(secret, body, "garbage", 300, ts), false);
    // Replay window: 5 minutes by default.
    assert.equal(verifyWebhookSignature(secret, body, header, 300, ts + 301), false);
    assert.equal(verifyWebhookSignature(secret, body, header, 900, ts + 301), true);
    // Rotation grace: either secret verifies against the dual-v1 header.
    const dual = sign("whsec_new", body, ts, "whsec_old");
    assert.equal(verifyWebhookSignature("whsec_new", body, dual, 300, ts), true);
    assert.equal(verifyWebhookSignature("whsec_old", body, dual, 300, ts), true);
    // Typed parsing.
    const event = parseWebhookEvent(body);
    assert.equal(event.event_id, "EVT-01J");
    assert.equal(event.data.tymeline_id, "TYM-01J");
    assert.throws(() => parseWebhookEvent('{"type":"record.created"}'));
    assert.ok(WEBHOOK_EVENT_TYPES.includes("record.created"));
  });

  test("webhook management helpers hit the documented paths", async () => {
    const sub = {
      id: "WHK-1",
      url: "https://example.com/hook",
      events: ["record.created"],
      project_id: "demo",
      active: true,
      allow_private: false,
      secret_hint: "cdcd",
      created_by: "owner",
    };
    const fake = switchableFetch();
    fake.setHandler(async (url, init) => {
      const pathName = new URL(url).pathname;
      if (pathName.endsWith("/rotate-secret")) {
        return jsonResponse(200, { ...sub, secret: "whsec_new" });
      }
      if (pathName.endsWith("/redeliver")) {
        return jsonResponse(202, { delivery_id: "DLV-2", status: "pending" });
      }
      if (pathName.endsWith("/deliveries")) {
        return jsonResponse(200, {
          deliveries: [{
            delivery_id: "DLV-1", event_id: "EVT-1", subscription_id: "WHK-1",
            status: "dead", attempt_count: 6, attempts: [],
          }],
          next_cursor: null,
        });
      }
      if (init.method === "POST") {
        return jsonResponse(201, { ...sub, secret: "whsec_once" });
      }
      if (init.method === "DELETE") {
        return jsonResponse(200, { id: "WHK-1", deleted: true });
      }
      if (pathName === "/v1/webhooks") {
        return jsonResponse(200, { webhooks: [sub] });
      }
      return jsonResponse(200, sub);
    });
    const client = new TymelineClient({
      apiKey: "k",
      agentId: "agent-test",
      spoolPath: false,
      fetchFn: fake.fetchFn,
    });
    const created = await client.createWebhook(
      "https://example.com/hook",
      ["record.created", "session.ended"],
      { projectId: "demo", description: "CI" },
    );
    assert.equal(created.secret, "whsec_once");
    assert.deepEqual(JSON.parse(fake.calls[0].init.body), {
      url: "https://example.com/hook",
      events: ["record.created", "session.ended"],
      allow_private: false,
      project_id: "demo",
      description: "CI",
    });
    const subs = await client.listWebhooks({ projectId: "demo", active: true });
    assert.equal(subs.length, 1);
    assert.equal(new URL(fake.calls[1].url).searchParams.get("active"), "true");
    await client.updateWebhook("WHK-1", { active: false });
    assert.deepEqual(JSON.parse(fake.calls[2].init.body), { active: false });
    const rotated = await client.rotateWebhookSecret("WHK-1", 60);
    assert.equal(rotated.secret, "whsec_new");
    const page = await client.listWebhookDeliveries("WHK-1", { status: "dead" });
    assert.equal(page.deliveries[0].status, "dead");
    await client.redeliverWebhook("WHK-1", "DLV-1");
    await client.deleteWebhook("WHK-1");
    assert.deepEqual(
      fake.calls.map((c) => `${c.init.method} ${new URL(c.url).pathname}`),
      [
        "POST /v1/webhooks",
        "GET /v1/webhooks",
        "PATCH /v1/webhooks/WHK-1",
        "POST /v1/webhooks/WHK-1/rotate-secret",
        "GET /v1/webhooks/WHK-1/deliveries",
        "POST /v1/webhooks/WHK-1/deliveries/DLV-1/redeliver",
        "DELETE /v1/webhooks/WHK-1",
      ],
    );
  });

  test(
    "integration: real server roundtrip",
    {
      skip: process.env.TYMELINE_TEST_BASE_URL
        ? false
        : "TYMELINE_TEST_BASE_URL not set",
      timeout: 60000,
    },
    async () => {
      const client = new TymelineClient({
        baseUrl: process.env.TYMELINE_TEST_BASE_URL,
        apiKey: process.env.TYMELINE_TEST_API_KEY,
        agentId: process.env.TYMELINE_TEST_AGENT_ID,
        spoolPath: tmpSpool(),
      });
      const projectId =
        process.env.TYMELINE_TEST_PROJECT_ID ?? "sdk-integration";
      const token = `zymurgy${Date.now()}`;

      const health = await client.health();
      assert.equal(health.status, "ok");

      const result = await client.remember({
        projectId,
        type: "timeline_event",
        title: `SDK integration ${token}`,
        sections: {
          Action: `Integration probe ${token} from the TypeScript SDK.`,
          Reason: "Verify the SDK against a live server.",
          Execution: "remember, recall, search, briefing.",
          Outcome: "Probe recorded.",
          Decisions: "None",
          "Outstanding actions": "None",
          "Next agent instructions": "None",
        },
      });
      assert.ok(result.tymeline_id, "expected a tymeline_id ack");
      assert.ok(!result.spooled, "write should not spool against live server");

      const recalled = await client.recall(result.tymeline_id);
      assert.ok(recalled.sections.Action.includes(token));

      const search = await client.searchMemory(token, { projectId });
      assert.ok(
        search.results.some((r) => r.tymeline_id === result.tymeline_id),
        "search should find the probe record",
      );

      const state = await client.getProjectState(projectId);
      assert.equal(typeof state, "object");

      const briefing = await client.getBriefing(projectId);
      assert.equal(typeof briefing, "object");

      const timeline = await client.getTimeline(projectId, { limit: 50 });
      assert.ok(
        timeline.items.some((i) => i.tymeline_id === result.tymeline_id),
        "timeline should contain the probe record",
      );

      const verification = await client.verify(projectId);
      assert.equal(typeof verification, "object");
    },
  );
});
