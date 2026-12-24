# Section A: issues found by T1

### A-1: concurrent agents that resolve conflicts lose committed decisions of other agents (same defect as B-1 and B-2)
- Scenario: A2   Severity: critical
- Expected: every row of main equals the last committed decision in the logs; no round silently lost.
- Actual (6 processes x 15 rounds, 90 merges, no error or gave-up round): wrong rows in 3 of 3 final runs. resolveConflicts, rule "higher version wins": 8, 32, 13 wrong rows (older version over newer). GUIDE 7.9 loop with a counter value: 55, 55, 1 wrong rows (also lost increments).
- With `A2_LOCK=1` (merge, read and resolve in one cross-process critical section): 0 and 0 wrong rows, so the cause is the source moving between reading the conflicts and writing the decisions, not the script's bookkeeping.
- Reproduce: `node test-drive/a.mjs A2`; minimal and deterministic: `test-drive/b-repro1.mjs` (see b-issues.md B-1, B-2).
- Likely cause: src/conflicts.ts `resolveConflicts`; GUIDE.md 7.9 step 3.

### Remarks
- A3: passes with a per-transfer token on the account rows (the scenario's validate rule kept: total and no negative). Conflicts were handled by discarding the sandbox and redoing the transfer, not by syncFromSource. Without the token no violation was seen either (5 to 6 rule refusals), but equal new balances are a clean merge by design.
- A6: dropping column b while a peer INSERTS a row with a b value merges (both orders) and the value is gone without a refusal. GUIDE 6 only promises a schema conflict for a changed value, so this is a design remark. When the editor of b merges second, there is no schema change for it to "undo": it has to redo its work. When the dropper merges second, re-adding the column merged.
- A7: the guard allows assigning `PRAGMA foreign_keys` (documented, restored after the call), so one call `PRAGMA foreign_keys=OFF; INSERT ...` stores a dangling row in the sandbox; mergeBack refused it ("constraints").

### Tried without finding a defect
A1 (8 workspaces, 1,600 rows, parallel merges), A3, A4 (4 agents x 25 rounds over 3 files: 90 merged, 10 refused by rules, all-or-nothing held), A5, A6 (all 24 orders of 4 compatible agents), A7, A8 (hand-over after close and after kill; 5 runs of two processes writing one sandbox, 200 of 200 writes; 30 runs of destroy() under a writing second holder, 41,683 acknowledged rows, none lost).
