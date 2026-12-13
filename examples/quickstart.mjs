/**
 * Tymeline TypeScript SDK quickstart.
 *
 * Build first (`npm run build`), start a Tymeline server, then:
 *
 *   TYMELINE_API_KEY=... TYMELINE_AGENT_ID=... node examples/quickstart.mjs
 */

import { TymelineClient } from "../dist/index.js";

const client = new TymelineClient({
  baseUrl: process.env.TYMELINE_BASE_URL ?? "http://127.0.0.1:8765",
  apiKey: process.env.TYMELINE_API_KEY ?? "tym_replace-me",
  agentId: process.env.TYMELINE_AGENT_ID ?? "agent-quickstart",
});

const projectId = process.env.TYMELINE_PROJECT_ID ?? "quickstart";

console.log("health:", await client.health());

// A session records start/end hooks and a handover automatically.
const session = client.session(projectId);
await session.start();

const ack = await session.actionCompleted("Ran the quickstart", {
  Action: "Exercised the TypeScript SDK end to end.",
  Reason: "Verify remember, search and briefing against a live server.",
  Execution: "Session hooks plus direct reads.",
  Outcome: "Quickstart completed.",
  Decisions: "None",
  "Outstanding actions": "None",
  "Next agent instructions": "Read the briefing before continuing.",
});
console.log("recorded:", ack);

await session.decisionMade("Adopted the TypeScript SDK", {
  Decisions: "Use @tymeline/sdk for Node agents.",
});

const found = await client.searchMemory("quickstart", { projectId });
console.log("search results:", found.results.length);

const briefing = await client.getBriefing(projectId);
console.log("briefing:", briefing);

await session.end();

// Anything spooled while offline replays in order.
console.log("spool flush:", await client.flushSpool());
