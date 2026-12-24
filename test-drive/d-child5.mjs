// D5: a three-file merge (or sync) killed by itself at one fault point. args: dir sandbox point
import path from "node:path";
import { L } from "./lib.mjs";
const [dir, sb, point] = process.argv.slice(2);
const ws = new L.Workspace({ defaultSourceBranch: "main", sandboxBranchName: sb });
for (const id of ["a", "b", "c"]) await ws.attachInstance(id, path.join(dir, `${id}.db`));
for (const id of ["a", "b", "c"]) await ws.executeInstance(id, "UPDATE t SET n = n + 1; INSERT INTO log(who) VALUES ('mine')");
await ws.saveWork("w");
L.setFaultHook(ws, (p) => { if (p === point) process.kill(process.pid, "SIGKILL"); });
await ws.mergeBack();
