// Creating your own databases: an app bootstraps two small DoltLite databases on first start, then works on them through a Workspace.
// createDatabase is the one place the library creates a database file. It commits your schema (a sandbox starts at the committed
// tip), never overwrites an existing file (FILE_EXISTS), and leaves nothing half-built behind when the schema fails.
// Run: node examples/ts/05-create-database.ts   (after npm run build; on Node 22.12 add --experimental-strip-types)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LibraryError, Workspace, createDatabase, type InstanceOutcome } from "doltlite-workspace";

const summarize = (outcomes: InstanceOutcome[]): string => outcomes.map((o) => `${o.instanceId}=${o.status}`).join(", ");

/** "Create if missing": safe to run on every start of the app. */
async function ensureDatabase(file: string, schema: string): Promise<"created" | "already there"> {
  try {
    await createDatabase(file, { schema, commitMessage: "schema v1", committer: { name: "My App", email: "app@example.invalid" } });
    return "created";
  } catch (error) {
    if (error instanceof LibraryError && error.code === "FILE_EXISTS") return "already there"; // nothing was touched
    throw error;
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlw-example-")); // your app would use its own data folder, which must already exist
const notesFile = path.join(dir, "notes.db");
const tagsFile = path.join(dir, "tags.db");
const notesSchema = "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO notes VALUES (1, 'first note');";
const tagsSchema = "CREATE TABLE tags(note_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (note_id, tag));";

try {
  // 1. First start: both databases are created. The schema SQL is your own trusted SQL, run without the workspace guard.
  console.log(`first start: notes=${await ensureDatabase(notesFile, notesSchema)}, tags=${await ensureDatabase(tagsFile, tagsSchema)}`);
  // 2. Every later start: the same calls change nothing.
  console.log(`second start: notes=${await ensureDatabase(notesFile, notesSchema)}, tags=${await ensureDatabase(tagsFile, tagsSchema)}`);
  console.log("files in the folder:", fs.readdirSync(dir).filter((f) => !f.startsWith(".")).join(", "));

  // 3. A bad schema creates nothing, and you get DoltLite's own error.
  try {
    await createDatabase(path.join(dir, "broken.db"), { schema: "CREATE TABLE t(a); CREATE TABLE t(b);" });
  } catch (error) {
    console.log("bad schema:", (error as Error).message, `(broken.db exists: ${fs.existsSync(path.join(dir, "broken.db"))})`);
  }

  // 4. Use them through the same thin library, like any other DoltLite database.
  const ws = new Workspace({ defaultSourceBranch: "main" });
  try {
    await ws.attachInstance("notes", notesFile);
    await ws.attachInstance("tags", tagsFile);
    await ws.executeInstance("notes", "INSERT INTO notes (body) VALUES (?)", ["second note"]);
    console.log("saveWork:", summarize(await ws.saveWork("add a note")));
    console.log("mergeBack:", summarize(await ws.mergeBack()));
    await ws.destroy();
  } catch (error) {
    await ws.destroy({ discard: true }).catch(() => undefined);
    throw error;
  }
  console.log("done");
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
