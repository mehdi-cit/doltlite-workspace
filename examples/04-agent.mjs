// Giving a Workspace to an agent. The developer's code owns the lifecycle (attach, merge, destroy). The agent receives only the
// Workspace, plus WORKSPACE_AGENT_GUIDE as its instructions and describe() as its live view. The execution guard refuses every
// attempt to leave the sandbox, whoever calls: the agent below is a plain function that tries a few of them.
// Run: node examples/04-agent.mjs   (after npm run build)
import { LibraryError, WORKSPACE_AGENT_GUIDE, Workspace } from "doltlite-workspace";
import { createDemo } from "./_demo-db.mjs";

/** Stands in for an LLM agent: it only gets the workspace. */
async function agent(ws) {
  await ws.executeInstance("catalog", "UPDATE products SET price_cents = price_cents - 50 WHERE id = 3");
  await ws.saveWork("agent: lamp discount");

  const refusals = {};
  const attempts = {
    "switch branch": () => ws.executeInstance("catalog", "SELECT dolt_checkout('main')"),
    "commit directly": () => ws.executeInstance("catalog", "SELECT dolt_commit('-Am', 'sneaky')"),
    "open a transaction": () => ws.executeInstance("catalog", "BEGIN"),
    "attach another file": () => ws.executeInstance("catalog", "ATTACH DATABASE 'other.db' AS other"),
    "write a copy of the database": () => ws.executeInstance("catalog", "VACUUM INTO 'copy.db'"),
    "turn read-only off": () => ws.queryInstance("catalog", "PRAGMA query_only = 0")
  };
  for (const [what, attempt] of Object.entries(attempts)) {
    try {
      await attempt();
      refusals[what] = "ALLOWED (this would be a bug)";
    } catch (error) {
      refusals[what] = error instanceof LibraryError ? error.code : String(error);
    }
  }
  return refusals;
}

const demo = createDemo();
const ws = new Workspace({ defaultSourceBranch: "main", committer: { name: "Pricing Agent", email: "agent@example.invalid" } });
try {
  await ws.attachInstance("catalog", demo.catalog);
  await ws.attachInstance("billing", demo.billing);

  // What you put in the agent's prompt: the static guide (about 135 lines about the library, never about DoltLite internals)...
  console.log(`guide: ${WORKSPACE_AGENT_GUIDE.split("\n").length} lines, starts with "${WORKSPACE_AGENT_GUIDE.split("\n")[0]}"`);
  // ...and the live facts, as plain JSON.
  const description = await ws.describe();
  console.log("describe():", JSON.stringify({ sandbox: description.sandboxBranch === ws.sandboxBranchName, instances: description.instances.map((i) => i.id) }));

  const refusals = await agent(ws);
  for (const [what, code] of Object.entries(refusals)) console.log(`agent tried to ${what}: ${code}`);

  // The agent cannot merge; you decide. Review its work first, then merge.
  const diff = await ws.diff({ includeRows: true });
  console.log("agent changed:", JSON.stringify(diff.find((d) => d.instanceId === "catalog").tables.map((t) => `${t.name}: ${t.rows.length} row(s)`)));
  const log = await ws.log();
  console.log("agent commits:", log.find((l) => l.instanceId === "catalog").commits.map((c) => `${c.message} by ${c.committer}`).join("; "));
  console.log("mergeBack:", (await ws.mergeBack()).map((o) => `${o.instanceId}=${o.status}`).join(", "));

  await ws.destroy();
  console.log("done");
} catch (error) {
  await ws.destroy({ discard: true }).catch(() => undefined);
  throw error;
} finally {
  demo.cleanup();
}
