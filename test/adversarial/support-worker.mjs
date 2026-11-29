// Child process for lifecycle/crash probes. Uses the built library (dist/), like a consumer would.
// argv[2] = JSON { action, files: [{id, file}], sandbox, killAt?, sql?, message? }
// Prints "READY", then markers "AT <point>" (and blocks forever there, so the parent can kill -9 at an exact point), then "DONE <json>".
import { Workspace, createDatabase } from "../../dist/index.js";

const args = JSON.parse(process.argv[2]);
const out = (line) => process.stdout.write(line + "\n");
const block = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); // never returns

const ws = new Workspace({ sandboxBranchName: args.sandbox, defaultSourceBranch: "main", busyTimeoutMs: args.busyMs ?? 2000 });
const hookKey = Symbol.for("doltlite-workspace.test-hook");
ws[hookKey] = (point) => {
  if (point === args.killAt) { out("AT " + point); block(); }
};

if (args.action === "create") {
  // wait for a shared start time so all creators race
  while (Date.now() < args.startAt) { /* spin */ }
  try {
    await createDatabase(args.target, { schema: `CREATE TABLE who(name TEXT); INSERT INTO who VALUES ('${args.name}');` });
    out("DONE created");
    process.exit(0);
  } catch (e) {
    out("ERROR " + JSON.stringify({ message: e.message, code: e.code }));
    process.exit(1);
  }
}

try {
  for (const f of args.files) await ws.attachInstance(f.id, f.file, { resume: args.resume === true });
  out("READY");
  let result = null;
  switch (args.action) {
    case "attach-only": break;
    case "execute": out("AT execute"); result = await ws.executeInstance(args.files[0].id, args.sql); break;
    case "save": out("AT save"); result = await ws.saveWork(args.message ?? "w"); break;
    case "merge": result = await ws.mergeBack(); break;
    case "sync": result = await ws.syncFromSource(); break;
    case "destroy": out("AT destroy"); await ws.destroy({ discard: args.discard === true }); break;
    case "merge-validate-reentrant": {
      // the validate hook calls back into the same workspace (args.reentrant = executeInstance | saveWork | previewMerge | queryInstance)
      const id = args.files[0].id;
      const calls = {
        executeInstance: () => ws.executeInstance(id, "INSERT INTO t VALUES (77,'v')"),
        saveWork: () => ws.saveWork("inside validate"),
        previewMerge: () => ws.previewMerge(),
        queryInstance: () => ws.queryInstance(id, "SELECT 1")
      };
      out("AT validate-start");
      result = await ws.mergeBack({ validate: async () => { await calls[args.reentrant](); return []; } });
      break;
    }
    case "hang": out("AT hang"); block(); break;
    default: throw new Error("unknown action " + args.action);
  }
  out("DONE " + JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  if (args.leak === true) { out("LEAKED"); } else process.exit(0);
} catch (e) {
  out("ERROR " + JSON.stringify({ message: e.message, code: e.code, partial: e.partial }));
  process.exit(1);
}
