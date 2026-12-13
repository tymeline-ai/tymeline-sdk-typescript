/** Tests: Connect OpenRouter (OAuth PKCE) + transport + golden path.
 * All OpenRouter calls mocked via injected fetchFn; no real key/code. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  OpenRouterTransport,
  codeChallengeFor,
  connectOpenRouterHeadless,
  connectOpenRouterLocalhost,
  exchangeOpenRouterCode,
  startOpenRouterConnect,
} from "../dist/index.js";

const FAKE_CODE = "auth_code_testonly";
const FAKE_KEY = "sk-or-testonly-not-a-real-key";

function recorder(behaviour) {
  const requests = [];
  const fetchFn = async (url, init) => {
    requests.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    return behaviour(url, init, requests.length);
  };
  return { requests, fetchFn };
}

const jsonResponse = (status, data) => ({
  status,
  json: async () => data,
});

test("localhost connect URL carries PKCE, state, key_label", () => {
  const req = startOpenRouterConnect({
    callbackUrl: "http://localhost:51423/callback",
  });
  const url = new URL(req.url);
  assert.equal(url.origin + url.pathname, "https://openrouter.ai/auth");
  assert.equal(url.searchParams.get("callback_url"),
    "http://localhost:51423/callback");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"),
    codeChallengeFor(req.codeVerifier));
  assert.equal(url.searchParams.get("state"), req.state);
  assert.equal(url.searchParams.get("key_label"), "Tymeline");
  assert.ok(!req.url.includes(req.codeVerifier));
  assert.equal(req.headless, false);
});

test("headless connect URL omits callback_url and state", () => {
  const req = startOpenRouterConnect();
  const url = new URL(req.url);
  assert.equal(url.searchParams.get("callback_url"), null);
  assert.equal(url.searchParams.get("state"), null);
  assert.equal(req.headless, true);
});

test("exchange posts code+verifier with attribution, key redacted", async () => {
  const req = startOpenRouterConnect();
  const rec = recorder(async () => jsonResponse(200, { key: FAKE_KEY }));
  const conn = await exchangeOpenRouterCode(FAKE_CODE, req.codeVerifier, {
    fetchFn: rec.fetchFn,
  });
  assert.equal(conn.apiKey, FAKE_KEY);
  assert.ok(!String(conn).includes(FAKE_KEY));
  const [sent] = rec.requests;
  assert.equal(sent.url, "https://openrouter.ai/api/v1/auth/keys");
  assert.equal(sent.init.headers["HTTP-Referer"], "https://www.tymelineai.com");
  assert.equal(sent.init.headers["X-OpenRouter-Title"], "Tymeline");
  assert.equal(sent.init.headers["X-OpenRouter-Categories"], "personal-agent,cli-agent");
  assert.deepEqual(sent.body, {
    code: FAKE_CODE,
    code_verifier: req.codeVerifier,
    code_challenge_method: "S256",
  });
});

test("exchange error paths are typed and never echo the code", async () => {
  for (const [status, message] of [
    [400, "Invalid code_challenge_method"],
    [403, "Invalid code or code_verifier"],
    [403, "Authorization code expired"],
  ]) {
    const rec = recorder(async () =>
      jsonResponse(status, { error: { message, code: status } }));
    await assert.rejects(
      exchangeOpenRouterCode(FAKE_CODE, "v".repeat(43),
        { fetchFn: rec.fetchFn }),
      (err) => err.status === status && err.message.includes(message) &&
        !err.message.includes(FAKE_CODE),
    );
  }
});

test("headless flow prompts for the pasted code", async () => {
  const shown = [];
  const rec = recorder(async () => jsonResponse(200, { key: FAKE_KEY }));
  const conn = await connectOpenRouterHeadless({
    prompt: async () => FAKE_CODE,
    show: (line) => shown.push(line),
    fetchFn: rec.fetchFn,
  });
  assert.equal(conn.apiKey, FAKE_KEY);
  assert.ok(shown.some((line) => line.includes("openrouter.ai/auth")));
  assert.ok(shown.every((line) => !line.includes("callback_url")));
});

test("localhost flow: any port, state checked, exchanged", async () => {
  const rec = recorder(async () => jsonResponse(200, { key: FAKE_KEY }));
  const conn = await connectOpenRouterLocalhost({
    fetchFn: rec.fetchFn,
    timeoutMs: 10000,
    openBrowser: async (url) => {
      const params = new URL(url).searchParams;
      const target = `${params.get("callback_url").replace("localhost", "127.0.0.1")}?code=${FAKE_CODE}` +
        `&state=${params.get("state")}`;
      const resp = await fetch(target);
      assert.equal(resp.status, 200);
    },
  });
  assert.equal(conn.apiKey, FAKE_KEY);
  assert.equal(rec.requests.length, 1);
});

test("localhost flow rejects state mismatch without exchanging", async () => {
  const rec = recorder(async () => jsonResponse(200, { key: FAKE_KEY }));
  await assert.rejects(
    connectOpenRouterLocalhost({
      fetchFn: rec.fetchFn,
      timeoutMs: 10000,
      openBrowser: async (url) => {
        const callback = new URL(url).searchParams.get("callback_url");
        await fetch(`${callback.replace("localhost", "127.0.0.1")}?code=${FAKE_CODE}&state=wrong`);
      },
    }),
    (err) => err.code === "openrouter_state_mismatch",
  );
  assert.equal(rec.requests.length, 0);
});

test("transport: Auto default, attribution, Private constraints", async () => {
  const rec = recorder(async () => jsonResponse(200, {
    model: "some/model",
    choices: [{ message: { content: "hello" } }],
    usage: { total_tokens: 5 },
  }));
  const transport = new OpenRouterTransport(FAKE_KEY,
    { fetchFn: rec.fetchFn });
  assert.ok(!String(transport).includes(FAKE_KEY));
  const result = await transport.chat(null,
    [{ role: "user", content: "Continue." }]);
  assert.equal(result.content, "hello");
  const [sent] = rec.requests;
  assert.equal(sent.body.model, "openrouter/auto");
  assert.deepEqual(sent.body.provider,
    { zdr: true, data_collection: "deny" });
  assert.equal(sent.init.headers["HTTP-Referer"],
    "https://www.tymelineai.com");
  assert.equal(sent.init.headers["Authorization"], `Bearer ${FAKE_KEY}`);
});

test("golden path: Model B uses memory written by Model A", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tymeline-vault-"));
  const statusPath = join(dir, "status.md");
  writeFileSync(statusPath, "# Status\n\n(nothing yet)\n");
  const FACT = "sync conflict-handling is half-built; two tests failing";

  const recA = recorder(async () => jsonResponse(200, {
    model: "model-a/pinned",
    choices: [{ message: { content: `Status update: ${FACT}.` } }],
    usage: {},
  }));
  const a = await new OpenRouterTransport(FAKE_KEY,
    { fetchFn: recA.fetchFn }).chat("model-a/pinned",
    [{ role: "user", content: "Summarise where the project stands." }]);
  assert.ok(a.content.includes(FACT));
  writeFileSync(statusPath, `# Status\n\n${a.content}\n`);

  const memory = readFileSync(statusPath, "utf8");
  const recB = recorder(async (url, init) => {
    const context = JSON.parse(init.body).messages
      .map((m) => m.content).join("\n");
    const answer = context.includes(FACT)
      ? `Picking up where we left off: ${FACT}. Shall we finish it?`
      : "I don't have any context on your project.";
    return jsonResponse(200, {
      model: "model-b/pinned",
      choices: [{ message: { content: answer } }],
      usage: {},
    });
  });
  const b = await new OpenRouterTransport(FAKE_KEY,
    { fetchFn: recB.fetchFn }).chat("model-b/pinned", [
    { role: "system", content: `Your persistent memory:\n\n${memory}` },
    { role: "user", content: "Continue my project." },
  ]);
  assert.ok(b.content.includes(FACT));
  assert.ok(b.content.includes("Shall we finish it?"));
});

test("cheap-routing caps + structured output tighten, never weaken, Private", async () => {
  const rec = recorder(async () => jsonResponse(200, {
    model: "fake/cheap:free",
    choices: [{ message: { content: "{}" } }],
    usage: { total_tokens: 3 },
  }));
  const transport = new OpenRouterTransport(FAKE_KEY, { fetchFn: rec.fetchFn });
  const schema = { type: "json_schema",
    json_schema: { name: "tymeline_summarise", strict: true,
                   schema: { type: "object" } } };
  await transport.chat("openrouter/free",
    [{ role: "user", content: "summarise" }],
    { maxTokens: 512, maxPricePrompt: 2.0, maxPriceCompletion: 8.0,
      responseFormat: schema, requireParameters: true });
  const sent = rec.requests[0];
  assert.equal(sent.body.model, "openrouter/free");
  assert.deepEqual(sent.body.response_format, schema);
  assert.deepEqual(sent.body.provider, {
    zdr: true, data_collection: "deny",
    max_price: { prompt: 2.0, completion: 8.0 },
    require_parameters: true,
  });
});
