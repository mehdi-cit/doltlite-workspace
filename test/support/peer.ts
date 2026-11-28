import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import readline from "node:readline";

/** Handle for peer-process.mjs. Spawned with process.execPath and an argument array (no shell). */
export class Peer {
  private child: ChildProcessWithoutNullStreams;
  private pending = new Map<number, (m: { ok: boolean; value: unknown }) => void>();
  private nextId = 1;

  constructor() {
    this.child = spawn(process.execPath, [path.resolve(import.meta.dirname, "peer-process.mjs")], {
      cwd: path.resolve(import.meta.dirname, "..", ".."),
      stdio: ["pipe", "pipe", "pipe"]
    });
    readline.createInterface({ input: this.child.stdout }).on("line", (line) => {
      const m = JSON.parse(line) as { id: number; ok: boolean; value: unknown };
      this.pending.get(m.id)?.(m);
      this.pending.delete(m.id);
    });
  }

  /** Send a command. Resolves with the value, rejects with the peer's error object. */
  send(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (m) => (m.ok ? resolve(m.value) : reject(m.value)));
      this.child.stdin.write(JSON.stringify({ id, cmd, ...args }) + "\n");
    });
  }

  /** Send without awaiting the answer (for `hold`). */
  fire(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
    return this.send(cmd, args);
  }

  async exit(): Promise<void> {
    const exited = new Promise<void>((r) => this.child.once("exit", () => r()));
    try { await this.send("exit"); } catch { /* ignore */ }
    await exited;
  }
}
