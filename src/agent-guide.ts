import { WORKSPACE_ALLOWED_DOLT_FUNCTIONS } from "./internal/guard.js";

/**
 * D38: a static guide to this library for agents and for the developers who instruct them. It describes only the library,
 * never DoltLite. The database's own AGENT.md is never read or returned. The allowlist is imported from the guard, never
 * copied by hand. A unit test checks that every method and error code named here exists, and that every public one is named.
 */
export const WORKSPACE_AGENT_GUIDE: string = `# Working with a Workspace

## What this is
A Workspace gives you a private sandbox copy of every attached database. Each database is an
instance with an id, for example "crm" or "billing". Everything you write goes to your
sandbox only. Nothing reaches the real data until the code that started you calls mergeBack,
and mergeBack is all or nothing across every instance.
- The sandbox is yours. The source is the real branch that the sandbox was copied from.
- The developer's code creates the databases (createDatabase), attaches them and ends the
  workspace (attachInstance, detachInstance, destroy, close). You do not call these. getInstance(id)
  returns the object of one instance.
- You only touch the tables you need. Tables you never write pass through every operation
  unchanged.

## If you were given an agent view
The developer may give you the object returned by agentView() instead of the workspace.
It has queryInstance, executeInstance, executeBatch, describe, listInstances, status, diff, log,
saveWork, previewMerge, previewSync and syncFromSource. It has no mergeBack: when your work
is saved and previewMerge reports clean: true, tell the developer it is ready to merge. It
cannot decide conflicts either: its syncFromSource refuses force and resolutions. When a sync
or a preview reports conflicts, tell the developer which tables and rows conflict.

## Reading the situation
- describe() returns the sandbox name, the prefix and the status of every instance in one
  call. Start here.
- listInstances() lists id (also as instanceId), sandbox branch and source branch (and the file
  path, except in an agent view).
- status() shows, per instance: uncommitted (your unsaved changes), unmergedCommits (saved
  work not yet merged), behindSource (changes on the source that your sandbox lacks),
  sourceDirty (someone has unsaved edits on the source) and ignoredChanges (content in
  tables that are never saved).
- diff(options) shows what your sandbox changed compared with its source. Options:
  instanceId, tables, includeRows, includeUncommitted, limit, offset, format ("rows" or
  "patch"). A table whose primary key changed is reported with primaryKeyChanged: true and
  no rows.
- log(options) lists your own commits (options: instanceId, limit).

## Reading and writing data
- queryInstance(id, sql, params) is read-only and takes exactly one statement. Use ?
  placeholders and pass the values in params. It never changes anything.
- executeInstance(id, sql, params) changes data. One call is one atomic unit. A single
  statement may use params. Several statements in one string run together or not at all, and
  take no params. The result has changes, lastInsertRowid and, for a single statement that
  returns rows, rows.
- executeBatch(id, [{ sql, params }, ...]) runs several statements, each with its own params,
  together or not at all (one transaction). Each entry holds exactly one statement. The
  result's results array has, per statement, changes, lastInsertRowid and any returned rows.
- getInstance(id).query(sql, params) and getInstance(id).execute(sql, params) do the same as
  the two calls above, under the same rules.
- Do not write BEGIN, COMMIT, ROLLBACK, SAVEPOINT or RELEASE. There are no transactions that
  span calls. Put the statements that must succeed together into one executeInstance call, or
  into one executeBatch call when they need params.
- Writes change your sandbox's working copy. They become history only when saveWork commits
  them.
- On an instance from getInstance(id), checkout and merge are refused. Do not use branch,
  add, commit, close or currentBranch either: saveWork, syncFromSource and mergeBack do that
  work for you.
- Values: integers beyond the safe range come back as bigint and BLOBs as Uint8Array. The
  library's own reports (outcomes, diffs, logs, status) are plain JSON: a bigint is a
  decimal string and a BLOB is { "$base64": "..." }. toJsonValue applies the same encoding
  to rows.

## What the guard refuses
Every call above runs under a guard, so you cannot leave your sandbox. It refuses with
NOT_ALLOWED_IN_WORKSPACE:
- every dolt_ function except these read-only ones: ${WORKSPACE_ALLOWED_DOLT_FUNCTIONS.join(", ")}. Reading system tables
  such as the log, status and diff tables is fine.
- writes to the dolt_nonlocal_tables table and to the per-table workspace, conflict and
  constraint-violation tables.
- ATTACH, DETACH and VACUUM, and TEMP tables, views and triggers (create a real table instead).
- pragmas outside a short list: reading the common settings, table_info and the other schema
  pragmas with an argument, and assigning foreign_keys or defer_foreign_keys (put back after
  every call) are fine; everything else, including database_list, is refused.
It refuses transaction control with TRANSACTION_CONTROL_NOT_ALLOWED. A string with several
statements given to queryInstance is INVALID_ARGUMENT. Version control changes only happen
through the methods below.

## The workflow
1. Work with executeInstance. Check your work with status() and diff().
2. saveWork(message) commits every instance. It skips instances with nothing to save, and it
   is safe to call again. If one instance fails, the others are still saved and the error
   lists every outcome.
3. Other people may have changed the source meanwhile. previewSync() shows what pulling
   their changes would do, and syncFromSource() pulls them into your sandbox, all instances
   or none. Your sandbox must be saved first. Do this before merging when status() shows
   behindSource above 0.
4. previewMerge() shows what mergeBack would do and changes nothing. If it reports clean:
   true, call mergeBack().
5. mergeBack() merges every sandbox into its source, all or nothing, and returns one outcome
   per instance. An instance that is already merged is reported as skipped, so calling it
   again is safe. It refuses when you have unsaved work, and when someone has unsaved edits
   on a source branch.
6. The developer's code calls destroy when everything is merged.
Both previews and the real calls take file locks for their whole length, so keep them short
and do not call them in a loop.

## Conflicts
When two sides changed the same row, previewMerge, mergeBack, previewSync and syncFromSource
report it. Nothing is changed. The error or preview has one report per instance:
dataConflicts (table, count), schemaConflicts and constraintViolations.
- Resolve by passing resolutions. "sandbox" means your work and "source" means the real
  branch (the library maps this for you):
  { crm: { default: "source", tables: { customers: "sandbox", orders: { rows: [{ pk: { id: 7 }, take: "source" }] } } } }
A row choice names the primary key columns of one conflicting row. Rows you do not name
follow the table choice, then the instance default. Tables without a primary key can only be
resolved as a whole table.
- force: true means your sandbox wins on every conflicting table or row, and only on those.
  Other people's non-conflicting changes are kept. Explicit resolutions win over force. Use
  force only when the developer told you to.
- Schema conflicts, a changed primary key and constraint violations cannot be resolved by
  choosing a side and cannot be forced. Fix the data in your sandbox, save and try again.

## Errors
A library error has a code. A DoltLite error keeps its original message and gets instanceId
and retryable. retryable: true means the database was busy: nothing was changed, and calling
the whole method again is the right thing to do. Never repeat a single statement yourself.
The codes:
- NO_SOURCE_BRANCH: no source branch could be determined for an instance.
- SOURCE_BRANCH_MISSING: the source branch does not exist in that database.
- SANDBOX_EXISTS: the sandbox branch already exists. The developer's code may resume it.
- SANDBOX_MISSING: a resume was requested but the sandbox does not exist. Nothing was
  created.
- INVALID_SANDBOX_NAME: a custom sandbox name does not start with the sandbox prefix.
- UNSAVED_WORK: a sandbox has uncommitted changes. Call saveWork first.
- SOURCE_DIRTY: a source branch has uncommitted changes made by someone else. They must
  commit or discard them first.
- UNMERGED_WORK: ending the workspace would lose work that is not merged or saved. Merge it,
  or the developer discards it on purpose.
- TRANSACTION_CONTROL_NOT_ALLOWED: transaction statements are not allowed. One execute call
  is one atomic unit.
- NOT_ALLOWED_IN_WORKSPACE: the guard refused the function, table or action named in the
  message.
- FILE_NOT_FOUND: the database file does not exist. Attaching never creates one; the developer's code uses createDatabase.
- FILE_EXISTS: createDatabase refuses to overwrite a file that already exists.
- FILE_IN_USE: compactDatabase refuses while a connection in this process has the file open.
- UNSUPPORTED_DATABASE: in-memory databases and databases with dolt_nonlocal_tables rules
  are not supported.
- UNSUPPORTED_DRIVER: the installed driver cannot support the guard.
- NOT_A_DOLTLITE_DATABASE: the file is a plain SQLite database without version control.
- INVALID_ARGUMENT: an argument is wrong (for example an empty message, several statements
  for queryInstance, a bad resolution).
The developer's own branch and file calls raise the following codes. You never see them:
- FOLDER_NOT_FOUND, FILE_UNREADABLE: a folder does not exist, or a folder or file cannot be read.
- BRANCH_EXISTS, BRANCH_MISSING, INVALID_BRANCH_NAME: a branch name is taken, unknown or not valid.
- BRANCH_PROTECTED, BRANCH_IN_USE: the main branch, or a branch with live sandboxes, cannot be
  renamed or deleted.
- REVISION_MISSING: there is no such branch or commit.
- SANDBOX_NOT_ALLOWED: a sandbox was given where only an ordinary branch is accepted.
- PROCESS_CRASHED: the separate process that ran the developer's database job ended during it.
Several failures at once arrive as a WorkspaceOperationError with operation, outcomes (one
per instance: succeeded, failed or skipped) and, for merges, the reports.

## Things to know
- Tables that the database ignores (listed in its ignore table) are never saved or merged.
  status() shows them as ignoredChanges: true. The developer must discard them on purpose to
  end the workspace.
- The sandbox name is generated and starts with the prefix. Other workspaces on the same
  files have sandboxes of their own.
- Never assume a call worked: read its outcomes. A skipped outcome is not a failure.
`;
