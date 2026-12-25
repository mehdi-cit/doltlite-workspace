// The jobs of examples/always-on, with a process that ends at a chosen moment. ALWAYS_ON_CRASH names a file that holds
// "<moment> <how often>": "before" = before the work, "after" = after the merge but before the answer.
import fs from "node:fs";
import * as jobs from "../../examples/always-on/db-jobs.ts";

function crash(moment) {
  const file = process.env.ALWAYS_ON_CRASH;
  if (!fs.existsSync(file)) return;
  const [when, times] = fs.readFileSync(file, "utf8").split(" ");
  if (when !== moment || Number(times) === 0) return;
  fs.writeFileSync(file, `${when} ${Number(times) - 1}`);
  process.kill(process.pid, "SIGKILL"); // like a crash: nothing after this line runs
  for (;;); // until the kill arrives
}

export async function changePrice(input, context) {
  crash("before");
  const answer = await jobs.changePrice(input, context);
  crash("after");
  return answer;
}
export const wasSaved = jobs.wasSaved;
export const slow = (ms) => new Promise((resolve) => setTimeout(() => resolve({ state: "saved" }), ms.wait));
