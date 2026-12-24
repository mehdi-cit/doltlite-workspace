# Section I issues (tester T4)

Issues found while running I1 to I6. Every issue names the script that shows it. Reproduction scripts are in `test-drive/`: `i.mjs` (scenario IDs), `i-http-server.mjs` and `i-http-repro.mjs` (I3), `i5-step.mjs` (I5), `i-docs.mjs` (I2 sample assembly).

### i-1: A server with one workspace per request stalls for 11 to 18 s under 30 concurrent writers
- Scenario: I3   Severity: high
- Expected: SCENARIOS I3: "the server stays responsive between requests" (every `/health` probe answers within 5 s). README "Concurrency": "Busy waits run in slices (the longest measured freeze is about 200 ms), but `COMMIT` waits up to `busyTimeoutMs` ... in one synchronous call". No stall of a whole process was expected beyond one busy timeout (5 s by default).
- Actual: two full I3 runs (2,000 requests, 30 clients): run 1 `/health` probes 8 of 63 failed, longest 17,834 ms; run 2 2 of 67 failed, longest 9,144 ms. Reduced runs (`i-http-repro.mjs`, 30 clients x 10 requests, keep-alive off): longest probe 11,470 ms; keep-alive on, 5 runs: 11,740 to 15,123 ms. Throughput about 5 writes per second for the whole server (300 requests in 50 to 61 s). A stall longer than the 5 s busy timeout means that more than one synchronous wait happens per request (not shown in the docs). Not confirmed which call blocks.
- Reproduce: `node test-drive/i-http-repro.mjs 30 10 0 0` (and `1 0` for keep-alive) with `i-http-server.mjs` next to it. Health max above 11 s in 6 of 6 reduced runs (both settings). Full I3 runs failed in 2 of 2 attempts.
- Likely cause: unknown. The driver is synchronous (documented); the stall is probably the synchronous COMMIT and merge waits on the single writer lock. Not located in source.

### i-2: Keep-alive clients get ECONNRESET on POST while the server stalls
- Scenario: I3   Severity: medium
- Expected: a request that is not aborted by the client gets its response (201, or a documented error). Per the guide, a refused or failed call is reported, not silently dropped.
- Actual: with keep-alive, 6 to 31 of 300 POSTs failed with ECONNRESET (no abort by the client); the server logged no error and every row whose 201 came back is on main. In the full I3 runs: 337 and 30 of 2,000 requests failed with ECONNRESET. Without keep-alive (`Connection` not reused), 0 of 300 failed, with the same server. The most likely mechanism: Node closes idle keep-alive sockets (keepAliveTimeout, 5 s) while the event loop is blocked by i-1, and the client reuses one in the same moment. A request that failed this way may or may not have landed on main, so the client cannot know (I3 showed 142 aborted requests that did land).
- Reproduce: `node test-drive/i-http-repro.mjs 30 10 1 0`, 5 runs: ECONNRESET 24, 7, 15, 16, 31, 6 of 300 (run once with keep-alive off: 0 of 300). Reduced control with 10 clients: 0 of 400.
- Likely cause: consequence of i-1 plus Node's keep-alive timers. The application needs keep-alive tuning or an unblocked event loop; the library gives no help here. Severity medium for the consumer; remark for the library.

### i-3: A source tag written by the current build is left behind when the old build destroys the sandbox
- Scenario: I5   Severity: medium
- Expected: SCENARIOS rule I2 "after every workspace has ended, no `doltlite-workspace/source/...` tag is left". GUIDE 7.10: "ending the sandbox removes it". The old build did not write the tag, the current build did (after `resume`).
- Actual: after the current build resumed an old sandbox and the old build later finished and destroyed a sandbox made by the current build (`ws-new00001`), `dolt_tags` still held `doltlite-workspace/source/ws-new00001`. Main data is correct. Later `checkFile` reports `tag left`.
- Reproduce: `node test-drive/i.mjs I5` (3 of 3 runs; step names in `test-drive/i5-step.mjs`: `old-seed`, `new-resume-1`, `new-finish-2`, `new-create-3`, `old-resume-3`, `tags`). The state is deterministic.
- Likely cause: the older version's `destroy` does not know the tag (its code is at `test-drive/.work/old/src`, commit 0dc69be); not a defect of the current build alone, but a mixed-version deployment leaves a tag that GUIDE 7.10 says must not exist. Open question for the owner: is a mixed-version deployment supported at all?

### i-4: The UNSUPPORTED_DRIVER message does not name the version to install
- Scenario: I6   Severity: low
- Expected: MINI-GUIDE section 17: `UNSUPPORTED_DRIVER` means "Install @dolthub/doltlite@0.51.15".
- Actual: the refusal text is "The installed @dolthub/doltlite ... does not behave the way the execution guard needs, so doltlite-workspace refuses to start: ... The guard was verified with @dolthub/doltlite". It does not give the version. Seen with @dolthub/doltlite 0.50.18 (`EXPLAIN failed (prepare: no such table: dolt_nonlocal_tables)`).
- Reproduce: a folder with `npm install <tgz> --legacy-peer-deps @dolthub/doltlite@0.50.18`, then the I6 check script (in `test-drive/i.mjs`, scenario I6). 1 of 1 runs.
- Likely cause: the message text of the driver probe (not located in source).

### i-5: MINI-GUIDE sample 18 does not run as written (MISSING_SOURCE)
- Scenario: I2 (mapper samples, I2b)   Severity: low (documentation)
- Expected: MINI-GUIDE 11 and 19: `compose` needs "every named source ... present, even if empty". Sample 18 must work after sample 19.
- Actual: sample 18 gives `rows` for `products` only; `catalog` (sample 19) names the source `categories`, so `compose` throws `MapperError MISSING_SOURCE: No rows were given for source "categories"`. Sample 18 also uses `known` and `catalog` that are defined only later or not at all. With `categories` added to `rows` (the only change, in the I2b variant "fixed"), the cycle runs and the bridge checks pass.
- Reproduce: `node test-drive/i.mjs I2b` (the as-written run fails, the fixed run passes). 1 of 1 runs.

### i-6: MINI-GUIDE sample 10 calls mergeBack with unsaved edits (UNSAVED_WORK)
- Scenario: I2   Severity: low (documentation)
- Expected: MINI-GUIDE 6 and 18: `saveWork` before `mergeBack`. Sample 10 follows sections 4 and 5, which leave unsaved edits.
- Actual: sample 10 throws `UNSAVED_WORK` on its second `mergeBack`. The library's refusal is right. A `saveWork` before sample 10 is the only change made (a bridge).
- Reproduce: run the MINI-GUIDE samples 1 to 10 in order with no saveWork between sections 5 and 10 (the I2 chain without its bridge). 1 of 1 runs.

### i-7: MINI-GUIDE sample 15 redeclares a type that sample 1 imports
- Scenario: I2   Severity: remark (documentation)
- Actual: sample 15 declares `type ConflictDecision`, which sample 1 imports. Pasted into one module it is a duplicate declaration. Not executed by I2 (types only).

### Remarks (not defects)
- R-1: The driver pin is not enforced at run time. `@dolthub/doltlite` 0.51.14 and 0.51.17 (installed with `--legacy-peer-deps`) pass the guard's self-test and give correct results (I6, `b-0.51.17`, `c-0.51.14`). npm refuses 0.51.17 without legacy options (ERESOLVE). Consistent with the README; the owner should decide whether the pin should be stricter.
- R-2: Throughput: one write (sandbox, save, merge, destroy) takes about 0.2 s on this machine (I3 and `i-http-repro.mjs`). Not in the docs; relevant for C-scenarios.
