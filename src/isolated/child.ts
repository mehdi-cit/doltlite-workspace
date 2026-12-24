// The program that runs inside the child process of JobProcess (index.ts). It loads the application's job module and runs its exported
// functions on request. It imports nothing from the library, so it starts fast and works with any build of it.
import type { ChildMessage, ParentMessage, SentError } from "./protocol.js";

const FIELDS = [
  "code", "errcode", "retryable", "instanceId", "path", // LibraryError and driver errors
  "operation", "outcomes", "reports", "problems", "timedOut", "conflictsChanged" // WorkspaceOperationError
] as const;

/** The parts of an error the parent rebuilds it from. An error with a part that cannot be sent keeps its name and message. */
function describe(error: unknown): SentError {
  if (!(error instanceof Error)) return { name: "Error", message: String(error), fields: {} };
  const source = error as unknown as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const name of FIELDS) {
    const value = source[name];
    if (value === undefined || typeof value === "function") continue;
    try { fields[name] = structuredClone(value); } catch { /* not sendable: the message still says what happened */ }
  }
  return { name: error.name, message: error.message, ...(error.stack === undefined ? {} : { stack: error.stack }), fields };
}

const send = (message: ChildMessage): void => { process.send?.(message); };

async function main(): Promise<void> {
  // the parent went away or closed: nobody is waiting for an answer
  process.on("disconnect", () => process.exit(0));
  let jobs: Record<string, unknown>;
  try {
    jobs = (await import(process.argv[2] as string)) as Record<string, unknown>;
  } catch (error) {
    send({ type: "load-failed", error: describe(error) });
    return;
  }
  process.on("message", (message: ParentMessage) => {
    void (async () => {
      const { run, name, input, jobId, attempt } = message;
      try {
        const job = Object.hasOwn(jobs, name) ? jobs[name] : undefined;
        if (typeof job !== "function") {
          send({ type: "unknown-job", run });
          return;
        }
        const value: unknown = await job(input, { jobId, attempt });
        send({ type: "done", run, value }); // a value that cannot be sent throws here, and is reported like any error of the job
      } catch (error) {
        send({ type: "failed", run, error: describe(error) });
      }
    })();
  });
  send({ type: "ready" });
}

void main();
