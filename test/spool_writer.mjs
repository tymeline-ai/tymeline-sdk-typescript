/**
 * helper: spools three writes against a dead server, announces
 * readiness on stdout, then sleeps so the parent test can SIGKILL it
 * and verify the spool survived.
 *
 * Usage: node spool_writer.mjs <spoolPath> <deadBaseUrl>
 */

import { TymelineClient } from "../dist/index.js";

const [spoolPath, baseUrl] = process.argv.slice(2);
if (!spoolPath || !baseUrl) {
  // Invoked without arguments (e.g. by a test-file glob): do nothing.
  process.exit(0);
}

const client = new TymelineClient({
  baseUrl,
  apiKey: "tym_writerkey",
  agentId: "agent-test",
  spoolPath,
  maxRetries: 0,
  timeoutMs: 2000,
});

for (let i = 1; i <= 3; i += 1) {
  const result = await client.remember({
    projectId: "P",
    type: "timeline_event",
    title: `writer-${i}`,
    sections: {
      Action: `Writer event ${i} spooled before SIGKILL.`,
      Reason: "crash-survival check.",
      Execution: "Spool three writes, then sleep.",
      Outcome: "Spooled.",
      Decisions: "None",
      "Outstanding actions": "Replay after restart.",
      "Next agent instructions": "Flush the spool and verify order.",
    },
  });
  if (!result.spooled) {
    console.error(`write ${i} was not spooled: ${JSON.stringify(result)}`);
    process.exit(1);
  }
}

console.log("SPOOLED 3");
setInterval(() => {}, 1000);
