// D6: file trouble, each case in its own process (d-file.mjs).
import path from "node:path";
import { run, scenario, assert, here } from "./lib.mjs";
scenario("D6", "file trouble: read-only, deleted, replaced, folder removed, lock left, copied in use", async (note) => {
  const script = path.join(here, "d-file.mjs"), problems = [];
  const names = (await run(script, ["list"]).done).out.trim().split(" ");
  for (const c of names) {
    const res = await run(script, [c]).done;
    let v;
    try { v = JSON.parse(res.out.trim().split("\n").at(-1)); } catch { problems.push(`${c}: exit ${res.code} ${res.signal} ${res.err.slice(-500)}`); continue; }
    if (res.code !== 0) problems.push(`${c}: exit ${res.code}`);
    delete v.steps.folder;
    note(c, v.steps);
    problems.push(...v.bad.map((x) => `${c}: ${x}`));
  }
  note("problems", problems);
  assert(problems.length === 0, problems.join("\n"));
});
