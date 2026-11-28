// Giving a Workspace to an agent. The developer's code owns the lifecycle (attach, merge, destroy). The agent receives only the
// Workspace, plus WORKSPACE_AGENT_GUIDE as its instructions and describe() as its live view. The execution guard refuses every
// attempt to leave the sandbox, whoever calls: the agent below is a plain function that tries a few of them.
// Run: node examples/ts/04-agent.ts   (after npm run build; on Node 22.12 add --experimental-strip-types)
import { LibraryError, WORKSPACE_AGENT_GUIDE, Workspace, type InstanceOutcome } from "doltlite-workspace";
import { createDemo } from "./_demo-db.ts";

const summarize = (outcomes: InstanceOutcome[]): string => outcomes.map((o) => `${o.instanceId}=${o.status}`).join(", ");

/** Stands in for an LLM agent: it only gets the workspace. Returns, per attempt, the error code the guard answered with. */
async function agent(ws: Workspace): Promise<Record<string, string>> {
  await ws.executeInstance("catalog", "UPDATE products SET price_cents = price_cents - 50 WHERE id = 3");
  await ws.saveWork("agent: lamp discount");

  const attempts: Record<string, () => Promise<unknown>> = {
    "switch branch": () => ws.executeInstance("catalog", "SELECT dolt_checkout('main')"),
    "commit directly": () => ws.executeInstance("catalog", "SELECT dolt_commit('-Am', 'sneaky')"),
    "open a transaction": () => ws.executeInstance("catalog", "BEGIN"),
    "attach another file": () => ws.executeInstance("catalog", "ATTACH DATABASE 'other.db' AS other"),
    "write a copy of the database": () => ws.executeInstance("catalog", "VACUUM INTO 'copy.db'"),
    "turn read-only off": () => ws.queryInstance("catalog", "PRAGMA query_only = 0")
  };
  const refusals: Record<string, string> = {};
  for (const [what, attempt] of Object.entries(attempts)) {
    try {
      await attempt();
      refusals[what] = "ALLOWED (this would be a bug)";
    } catch (error) {
      refusals[what] = error instanceof LibraryError ? error.code : String(error); // error.code is a LibraryErrorCode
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
  const guideLines = WORKSPACE_AGENT_GUIDE.split("\n");
  console.log(`guide: ${guideLines.length} lines, starts with "${guideLines[0]}"`);
  // ...and the live facts, as plain JSON.
  const description = await ws.describe();
  console.log("describe():", JSON.stringify({ sandbox: description.sandboxBranch === ws.sandboxBranchName, instances: description.instances.map((i) => i.id) }));

  const refusals = await agent(ws);
  for (const [what, code] of Object.entries(refusals)) console.log(`agent tried to ${what}: ${code}`);

  // The agent cannot merge; you decide. Review its work first, then merge.
  const diff = await ws.diff({ includeRows: true });
  const tables = diff.find((d) => d.instanceId === "catalog")?.tables ?? [];
  console.log("agent changed:", JSON.stringify(tables.map((t) => `${t.name}: ${t.rows?.length ?? 0} row(s)`)));
  const commits = (await ws.log()).find((l) => l.instanceId === "catalog")?.commits ?? [];
  console.log("agent commits:", commits.map((c) => `${String(c.message)} by ${String(c.committer)}`).join("; "));
  console.log("mergeBack:", summarize(await ws.mergeBack()));

  await ws.destroy();
  console.log("done");
} catch (error) {
  await ws.destroy({ discard: true }).catch(() => undefined);
  throw error;
} finally {
  demo.cleanup();
}
