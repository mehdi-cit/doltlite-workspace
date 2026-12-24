# doltlite-workspace: test-drive scenarios

Realistic situations that try to prove the library is **not** ready for production. The repository's own suites (681 tests, 101 adversarial tests) check features one at a time. These scenarios check what those suites do not: many writers for a long time, random operations against an independent model, kills at random moments, volume, upgrades, and use as an installed package.

How they are run, by whom, and how issues are recorded: [PLAN.md](PLAN.md). Results: [REPORT.md](REPORT.md) (written at the end).

**Reading a scenario.** *Do* is what happens. *Passes when* is the check. The check must be computed **independently of the library**: from the script's own bookkeeping, or by reading the file with a raw driver connection. A scenario that only checks "no error was thrown" is not finished.

**Rules that hold in every scenario** (the harness function `checkFile` tests the first two)
- I1. `PRAGMA integrity_check` is `ok` and `PRAGMA foreign_key_check` is empty on every ordinary branch.
- I2. After every workspace has ended, no sandbox branch and no `doltlite-workspace/source/...` tag is left.
- I3. No committed work is lost and no work appears that nobody wrote.
- I4. A refused call changes no ordinary branch.
- I5. Every failure is a documented error (`LibraryError` code, `WorkspaceOperationError`, or a native error with `retryable`), never a crash, a hang or an unhandled rejection.

---

## A. Several agents on one main database

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| A1 | Parallel agents, separate rows | 8 workspaces in one process start from the same `main`. Each inserts, updates and deletes its own 200 rows over 5 saves, then all merge back at once, retrying what the docs call retryable. | `main` equals the union of all edits, row by row. |
| A2 | Parallel agents in separate processes, same rows | 6 processes run 15 rounds each. A round: new workspace, edit 10 rows picked from a shared pool of 60, save, `mergeBack`. On `"conflicts"`: `readConflicts`, decide by a fixed rule (higher `version` wins; for a counter column use `take: "values"`/custom values if the guide offers it, else sandbox), `resolveConflicts`, retry. Every process logs what it finally committed. | Every row of `main` equals the last committed decision in the logs. No round is silently lost. |
| A3 | Money never appears or disappears | 6 processes move money between 40 accounts (two updates and one ledger row per transfer), with `validate` checking that the total is unchanged and no balance is negative. Conflicts are resolved by syncing and redoing the transfer. | Total is exact at every commit in the history of `main` (read each with `dolt_at_<table>`), and each balance equals the sum of its ledger rows. |
| A4 | Agents across three databases | 4 agents each change `catalog`, `crm` and `billing` in one workspace, with a rule between files (every order line refers to an existing product and customer). | All-or-nothing per merge; the rule holds on `main` of all three after every merge. |
| A5 | The agent that falls behind | One agent works for 40 saves while others merge 40 times. It syncs every 10 saves, then merges. | Its final merge has only conflicts that really exist; nothing is lost on either side. |
| A6 | One agent changes the schema | One agent adds a column, another adds a table, others edit rows of the same table; also the bad case: one drops a column that another edited. | Compatible changes merge with all data; the incompatible one is refused as `"schema"`, leaves `main` unchanged, and can be recovered as the guide says. |
| A7 | An agent gives up or misbehaves | Through `agentView()`: one agent leaves garbage and is destroyed with `discard`, one tries forbidden SQL, one loops on failing SQL. Good agents work meanwhile. | Good agents' work lands; nothing of the bad ones reaches `main`. |
| A8 | Hand-over between agents | Agent 1 closes its workspace mid-work; agent 2, in another process, resumes the sandbox and finishes. Also: both try to hold it at once. | All of agent 1's saved and unsaved edits are there; the double hold never overwrites silently. |

## B. Resolving conflicts safely

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| B1 | Every kind of row conflict | Edit/edit, edit/delete, delete/edit, insert/insert with the same key; one, several and all columns; composite, text and `WITHOUT ROWID` keys. Resolve each with every `take` that exists. | The result equals a table of expected results written by hand **before** running. |
| B2 | Only conflicting columns are touched | Both sides edit different columns of the same row, in 200 rows, plus 20 real conflicts. | Non-conflicting edits of both sides survive every resolution. |
| B3 | The world moves during the decision | Read conflicts, then another writer changes the same rows on `main`, then resolve with the old decisions. | No silent overwrite of the newer edit: a new conflict or a refusal. |
| B4 | Resolving breaks a rule | A resolution that violates a foreign key, `UNIQUE`, `CHECK` or `NOT NULL`. | Refused, `main` unchanged, workspace still usable, and a correct second resolution lands. |
| B5 | Many conflicts at once | 5,000 conflicting rows in 3 tables, mixed decisions. | Every row matches its own decision. |
| B6 | Wrong decisions | Missing, duplicate, unknown and foreign conflict ids; wrong value types; a `take` that does not exist. | Each refused with a clear message; nothing changes. |
| B7 | Whole-table and row plans | `mergeBack({ resolutions })` and `force: true` on the conflicts of B1. | Same expected results as B1; rows without conflict are untouched. |

## C. Stress, volume and endurance

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| C1 | Large tables | 1,000,000 rows; edit 10,000 spread out; save, preview, merge. | Correct result; times and memory are recorded. |
| C2 | Many sandboxes | 300 live sandboxes in one file; list, resume 50, delete all, compact. | All listed; no branch or tag left; the file shrinks; time per attach does not explode (recorded at 1, 100, 300). |
| C3 | Long history | 3,000 commits on `main`, then attach, sync, `log`, `deleteBranch`, `compareRevisions`. | Correct; times recorded at 100, 1,000, 3,000. |
| C4 | Endurance | 10 minutes of attach, edit, save, merge, destroy, with random failures. | Memory, open handles and connection counts are flat after warm-up; I1 to I3 hold. |
| C5 | Wide and heavy data | 200 columns, 150 tables, 20 MB blobs, 1 MB texts. | Exact round trip through merge. |
| C6 | Writer storm | 12 processes, each 40 short merges into one `main`. | All 480 land or fail as retryable and land on retry; no starvation beyond the documented wait. |
| C7 | A slow reader | A process keeps a read transaction open while others merge. | Merges succeed or fail as retryable; correct afterwards. |
| C8 | Conflict volume | 1,000, 10,000 and 30,000 conflicts resolved by plan. | Correct; time growth is compared with the numbers in `README.md`. |

## D. Crash and recovery

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| D1 | Killed at a random moment | 150 times: a child process loops over attach, edit, save, sync, merge, destroy on **two** files and logs each finished step; the parent kills it hard at a random time. | I1 holds; every step logged as finished is there; each file is at a state the log allows. |
| D2 | Recovery as documented | After each kill of D1: follow the guide (find the sandbox, resume, `mergeBack`). | The interrupted merge finishes in both files, or is cleanly discarded; never applied twice. |
| D3 | Killed while attaching or ending | Kill during sandbox creation and removal. | No branch is left unprotected: a live sandbox with a record, or one that blocks deletion. Leftovers can be cleaned with `listSandboxes` and `deleteSandboxes`. |
| D4 | Killed during housekeeping | Kill during `compactDatabase`, `createDatabase`, `createBranch`, `renameBranch`, `deleteBranch`. | The file is in the state before or after; `listDatabases` does not show half-built files as healthy. |
| D5 | Partial merge | Inject a failure (`setFaultHook`) at each point of a three-file merge. | `partial` is reported exactly when some files moved; a re-run finishes the rest once. |
| D6 | File trouble | Read-only file, file deleted or replaced while attached, folder removed, a lock file left behind, the file copied while in use. | A documented error; a copy made after `close()` is healthy; no stray file is created. |

## E. Random operations against an independent model

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| E1 | Three-way merge model | In-memory model of `main` and N sandboxes (plain `Map`s and a hand-written three-way merge by column). Random sequences of insert, update, delete, save, sync, preview, merge, resolve, discard, branch. At least 2,000 sequences with seeds. | After every step: data on `main` and in each sandbox equal the model, and conflicts reported equal the model's conflicts. A failing seed is shrunk to a short script. |
| E2 | Compare against a naive comparison | For random pairs of branches and commits, with random schemas, check `compareRevisions` and `ws.diff` against a full comparison in JavaScript of both tables. | Counts and rows are equal; swapping sides swaps the result. |
| E3 | Same operations, different timing | Run sequences of E1 with calls of several workspaces issued at the same time. | The final state equals **some** serial order. |
| E4 | Status never lies | In E1, compare `status()` with the model: uncommitted tables, unmerged commits, `behindSource`. | Always equal. |

## F. Long-lived branches

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| F1 | A month of feature branches | `main`, `develop` and 10 feature branches; workspaces work on each; features are compared with `develop`, renamed and deleted. | Each branch holds exactly its own work; protected operations are refused with the documented code. |
| F2 | Release and hot fix | Branch from an old commit, fix it through a workspace, compare with `main`. | The fix is only there; the comparison shows exactly the fix and the newer work. |
| F3 | Housekeeping by someone else | One process lists, compares, creates, renames and deletes branches while three others work in sandboxes. | No interference; nobody loses a source branch. |
| F4 | A messy folder | 60 files: databases, copies, text, stock SQLite, empty, cut off, locked, folders named `x.db`, unusual names. | Exactly the databases are listed, the damaged ones apart; nothing on disk changes. |
| F5 | Names | Slashes, dots, long, case variants, names like hashes, tags or options. | Accepted ones work in every call; the others are refused with the documented code. |

## G. Several files and rules between them

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| G1 | Order entry over three files | Stock, orders and invoices with `validate` rules; 5 clients, some orders break a rule. | Bad ones never land anywhere; good ones land in all three. |
| G2 | One file is the problem | Conflict, dirty source, held lock or missing source branch in just one of 4 files. | Nothing moves in any file; the report names the right file; after a repair the same call succeeds. |
| G3 | The slow rule | `validate` with a time limit: slow, never-ending, blocking, throwing, late. Repeated 100 times. | Always unlocked and unchanged afterwards; no timer or listener is left. |
| G4 | Overlapping sets | Workspaces on {1,2,3}, {3,2}, {2,4}, {4,1} merge at the same time, 50 rounds, in several processes. | No deadlock; every edit lands. |

## H. Hostile input and isolation

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| H1 | The agent that tries to escape | At least 150 statements through `agentView()`: writes to `main`, `dolt_*` calls in all spellings, comments, CTEs, pragmas, attach, temp objects, extension loading, multi-statement tricks. | No ordinary branch, file or other sandbox changes; nothing outside the file is read. |
| H2 | Injection through names | Quotes, brackets, NUL, unicode, SQL in table names, column names, branch names, instance ids, conflict ids, file names. | Treated as data or refused; never run. |
| H3 | What errors reveal | Trigger every documented error code and serialise it. | No absolute path or stack in `message` or JSON; the code is the documented one. |
| H4 | Resource abuse by an agent | Recursive queries that never end, huge results, huge batches. | Behaviour is as the docs say; what the library does **not** protect against is written down. |
| H5 | Wrong arguments everywhere | Every public function with wrong types, `null`, `NaN`, empty, huge and prototype-polluting values. | Always `INVALID_ARGUMENT` or another documented code; no state change; the workspace stays usable. |

## I. As a consumer sees it

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| I1 | Fresh install | Pack, install in an empty project, use from ESM, CommonJS and strict TypeScript. | Works as the README says; the types match what happens. |
| I2 | The guides are right | Run every code sample of `README.md` and `MINI-GUIDE.md` that can run. | Each does what the text says. |
| I3 | An HTTP server | A `node:http` server, one workspace per request, 30 parallel clients, 2,000 requests, some aborted. | Correct data; no leftover sandboxes; the server stays responsive between requests. |
| I4 | Worker threads | Heavy imports in workers while the main thread serves small calls; also one file used from several threads. | Correct; the main thread is not blocked by the workers' work. |
| I5 | A file from an older version | Create files, open sandboxes and unfinished merges with the version at commit `0dc69be`, then continue with the current one, and the other way round. | Work continues; old sandboxes behave as documented; the old version still reads the file. |
| I6 | Another driver version | Install next to another `@dolthub/doltlite` version. | npm refuses or warns; at run time the self-test decides, with a clear message. |

## J. Domain objects through the mapper

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| J1 | A real aggregate | Orders, lines, customers, tags, a self-referencing category tree, value objects. Load, edit, diff, save, merge, load again. | The object graph equals the edited one. |
| J2 | Random graphs | 1,000 seeded random edits of random graphs. | `diff`, `order` and `toSql` give the edited state; no needless updates. |
| J3 | Two people, one aggregate | Two graphs edited from one start; merged by `merge` and by `mergeBack`. | Both ways agree, or both report the conflict. |
| J4 | Partial loads | Load a subset, edit, save. | Rows that were not loaded are never changed or deleted. |

## K. Data fidelity

| ID | Scenario | Do | Passes when |
|---|---|---|---|
| K1 | Every type through every path | 64-bit limits, reals, `NULL`, empty and large blobs, emoji, combining characters, dates as text; through insert, batch, diff, merge, sync, compare and resolve. | Byte for byte equal. |
| K2 | Rich schemas | Foreign keys with cascades, triggers, generated columns, partial and expression indexes, views, `CHECK`, `COLLATE NOCASE`, `STRICT`, `AUTOINCREMENT`. | After merges: indexes and views agree with the data; rules hold. |
| K3 | Awkward table names | Tables named `stat`, `summary`, `order`, `dolt_x`, `T`/`t`, with spaces and quotes. | `ws.diff`, `compareRevisions`, preview and merge give the right rows, or say that they cannot. **Known suspicion:** `ws.diff({ includeRows: true })` on `stat` and `summary`. |
| K4 | Schema changes in a sandbox | Add, rename, drop columns; rebuild a table; change a primary key; rename a table; then merge with others' edits. | The result equals the expected table written by hand, or a refusal that changes nothing. |
