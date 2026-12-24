# Test-drive plan

Tests every scenario of [SCENARIOS.md](SCENARIOS.md) (61 scenarios, sections A to K) against commit `4b9960a`, version 0.1.0. The test drive **finds and records** problems. It fixes nothing: a fix is decided by the owner afterwards.

## Who does what

Haiku 5.5 is used where the scenario states the expected result exactly. Sonnet 5.6 is used where the tester must design concurrency, a model or a kill test, and must tell a library bug from a script bug.

| Tester | Sections | Scenarios | Model | Wave | Why this model |
|---|---|---|---|---|---|
| T1 | A, B | 15 | Sonnet 5.6 | 1 | many processes, conflict bookkeeping |
| T2 | E, G | 8 | Sonnet 5.6 | 1 | independent model, shrinking of failures |
| T3 | F, K | 9 | Haiku 5.5 | 1 | expected results can be written by hand |
| T4 | I, J | 10 | Haiku 5.5 | 1 | install, samples, round trips |
| T5 | D | 6 | Sonnet 5.6 | 2 | kill timing and log-based reasoning |
| T6 | H | 5 | Haiku 5.5 | 2 | long lists of inputs, simple check |
| T7 | C | 8 | Sonnet 5.6 | 3, alone | measurements need a quiet machine |

The coordinator (the main session) starts the waves, **reproduces every reported issue itself**, checks the scripts for checks that cannot fail, and writes `REPORT.md`. Waves exist because the machine has 8 cores: too much at once would cause false timeouts.

## Files

- `lib.mjs`: shared harness (runner, seeds, raw access, `checkFile`, processes). Testers do not change it.
- `<section>.mjs`: the scenarios of a section, for example `a.mjs`; helper processes are `<section>-*.mjs`. Run all: `node test-drive/a.mjs`. Run one: `node test-drive/a.mjs A3`.
- `results/<section>.json`: written by the runner. Never by hand.
- `results/<section>-issues.md`: what the tester found.
- `REPORT.md`: the final, verified result.

## Rules for testers

1. **Read first:** `test-drive/SCENARIOS.md` (the general rules and your sections), `test-drive/lib.mjs`, `MINI-GUIDE.md`, and the parts of `GUIDE.md` and `README.md` your scenarios touch. The documentation is the contract. Read `src/` only to explain a failure.
2. **Create files only** in `test-drive/` with your section's names, and in temp folders from `tempDir()`. Never change `src/`, `test/`, `dist/`, the docs, `package.json`, `lib.mjs` or another tester's files. No git commands that write. No `npm run build`, no `npm install` in the repository. Never read or print a `.env` file.
3. **Independent checks.** Compute the expected result from your own bookkeeping or read it with `raw()`. Never compare the library with itself.
4. **Every check must be able to fail.** For each scenario, break the expected value or the action once, see the scenario fail, and undo it. Record it with `note("control", "<what you broke and what it reported>")`.
5. **Do every scenario at the size given.** If one cannot run at that size, reduce it and say so with `note("reduced", "...")`. If one cannot be done, record why. Never drop one silently and never weaken a check to get a pass.
6. **A failure is first suspected to be yours.** Check the guide, then write the shortest script that still shows it. Report it as an issue only if it contradicts the documentation or rules I1 to I5, or if a reasonable user would be harmed (then say it is a design remark). A FAIL that is a real issue **stays** a FAIL in the results.
7. **Load:** at most 4 busy processes at a time in waves 1 and 2, unless the scenario names a number. Keep one script run under 10 minutes, use background runs for longer ones, and kill only processes you started. No timing limits in waves 1 and 2 except the hang limit.
8. **Seeds:** all randomness comes from `rng(seed)`; print the seed on failure.

## Recording an issue

In `results/<section>-issues.md`, one block per issue:

```
### <section>-<n>: <one-line statement of the defect>
- Scenario: A3   Severity: critical | high | medium | low | remark
- Expected: ... (with the sentence of the docs or the rule it breaks)
- Actual: ...
- Reproduce: complete script of at most 40 lines, and how often it fails (n of m runs)
- Likely cause: file:line, or "unknown"
```

Severity: **critical** = data lost, wrong or corrupted without an error; **high** = a crash, a hang, a file left locked, or isolation broken; **medium** = wrong answer or wrong error without loss; **low** = unclear message or documentation; **remark** = not a defect, but worth knowing. No issues: the file says "No issues found" and lists what was tried.

## When it is good enough

"Production grade" is claimed only if: no critical or high issue is open; every scenario ran at its stated size or the reduction is explained; every check was shown able to fail. The report names what this does not prove (one machine, Windows, one driver version, hours rather than months).
