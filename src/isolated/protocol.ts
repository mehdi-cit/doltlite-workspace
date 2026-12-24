// The messages between JobProcess (index.ts) and its child process (child.ts).

export interface SentError { name: string; message: string; stack?: string; fields: Record<string, unknown> }

export interface ParentMessage { run: number; name: string; input: unknown; jobId: string; attempt: number }

export type ChildMessage =
  | { type: "ready" }
  | { type: "load-failed"; error: SentError }
  | { type: "unknown-job"; run: number }
  | { type: "done"; run: number; value: unknown }
  | { type: "failed"; run: number; error: SentError };
