// app.ts: start, stop, and the two calls your user interface needs. Replace the declared functions by your own.
import { DatabaseService, type Answer, type Choice } from "./db-service.ts";
import type { PriceChange } from "./db-jobs.ts";

declare function alertOperator(event: string, data: object): void;             // your monitoring
declare function notifyUser(answer: Answer): void;                             // for example a message in the user's inbox
declare function assertOwnsRequest(userId: string, requestId: string): void;   // throws when it is somebody else's request

export async function startApp() {
  // A supervisor (a container platform, systemd, pm2) has to restart this process when it ends. After an unknown error a restart
  // is the safe way: every accepted request is in the journal, and recover() finishes it.
  const stop = (reason: string) => (error: unknown) => { alertOperator(reason, { name: (error as Error | undefined)?.name }); process.exit(1); };
  process.on("uncaughtException", stop("uncaughtException"));
  process.on("unhandledRejection", stop("unhandledRejection"));

  const service = new DatabaseService({ jobs: new URL("./db-jobs.ts", import.meta.url), journal: "./data/journal", log: alertOperator });
  process.once("SIGTERM", () => { void service.close().then(() => process.exit(0), stop("close")); });

  // Before the first request: finish what was interrupted, and tell the users about everything that needs them.
  for (const answer of await service.recover()) notifyUser(answer);

  const rejected = (error: unknown) => {
    alertOperator("rejected", { name: (error as Error).name });
    return { state: "rejected" as const, message: "Your request was not accepted. Nothing was changed by it." };
  };
  return {
    /** `requestId` is made by the user interface when the form is opened, so that sending it twice does the work once. */
    async savePrice(userId: string, requestId: string, change: PriceChange) {
      try { assertOwnsRequest(userId, requestId); return await service.submit("changePrice", { ...change }, requestId); } catch (error) { return rejected(error); }
    },
    async choose(userId: string, requestId: string, choice: Choice, corrected?: PriceChange) {
      try { assertOwnsRequest(userId, requestId); return await service.choose(requestId, choice, corrected); } catch (error) { return rejected(error); }
    }
  };
}
