# Issues found by CI on commit 4b9960a (run 51620305524)

### ci-1: on Linux, listDatabases creates a lock file next to every database it opens
- Scenario: F4   Severity: medium (requirement R1: "Listing changes nothing in the folder and creates no file")
- Expected: the folder is unchanged after `listDatabases(folder)`.
- Actual: on Linux the read-only open of the driver creates `.<name>-lock` (53 bytes) for every file with a DoltLite header, damaged ones included. The databases themselves are listed correctly and the CI assertion that failed is only about these extra files. On Windows a read-only open creates none.
- Reproduce: `npx vitest run test/integration/list-databases.test.ts` on Linux: fails in 2 of 2 jobs (Node 22.12.0 and 24). Not reproducible on the test machine (Windows, no WSL).
- Likely cause: the driver itself; `src/list-databases.ts` opens each candidate through `readFile`. Deleting the lock file afterwards is NOT a safe fix: another process may be using it.
- To check with the fix: `listBranches` and `compareRevisions` open files the same way, so they probably create the lock file too on Linux.

Not tested: macOS (GitHub never assigned a machine: "The job was not acquired by Runner"). On Linux the adversarial suite, smoke test and example type check were skipped after this failure.
