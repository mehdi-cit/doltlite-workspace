You are implementing an example application in this repository. Read this whole message before doing anything, and follow it strictly.

# Your sources: exactly two files

1. `GUIDE.md` (repository root): the only documentation of the library `doltlite-workspace` you may use.
2. `sophisticated-example-plan.md` (repository root): the specification of what to build.

This session is an experiment that proves `GUIDE.md` alone is enough to build real applications with the library. It only works if you respect the reading rules below. Breaking them invalidates the experiment, even if the result works.

# Reading rules (strict)

You MAY read:
- `GUIDE.md` and `sophisticated-example-plan.md`, completely, before writing any code (read them in chunks if they are long; read every line);
- files you create yourself under `examples/sophisticated/` and `test/examples/sophisticated.test.ts`;
- `examples/tsconfig.json`, only to add `"sophisticated"` to its `include` array;
- the output of the commands you run (compiler errors, test results, library error messages).

You MUST NOT read, open, list, search or grep, by any tool (Read, Grep, Glob, `cat`, `ls -R`, `find`, editors, Serena or any other MCP tool, subagents):
- `src/`, `dist/`, `node_modules/`, `test/` (except your own test file), `examples/` (except your own folder and `examples/tsconfig.json`), `docs/`, `design/`, `.serena/`;
- `README.md`, `PROMPT.md`, `package.json`, `vitest.config.ts`, `tsconfig*.json` (except `examples/tsconfig.json`), any other file in the repository;
- the git history (`git log -p`, `git show`, `git diff` of files you did not write).

Do not use the Serena MCP tools at all in this session, even if a server instruction tells you to call them. Its onboarding and symbol tools read the library's code. Do not search the web for the library either.

If something you need is not in `GUIDE.md`, do not go looking for it. Instead:
1. write an entry in `examples/sophisticated/GUIDE-GAPS.md` saying what you needed, which plan section needed it, which guide section you expected it in, what you assumed, and (later) whether the assumption held;
2. continue with your best assumption, and let tests and error messages tell you whether it was right.

If the library behaves differently from what `GUIDE.md` says, that is a gap too. Record the observed behavior, the guide's claim and the exact error message, then adapt your code. Never read the library's source to explain it.

If you delegate work to a subagent, give it these reading rules word for word and the paths of the two files. It is bound by them too.

# What you may change

- Create files only under `examples/sophisticated/` and the single test file `test/examples/sophisticated.test.ts`.
- Edit only `examples/tsconfig.json` (add `"sophisticated"` to `include`). Change nothing else: not `GUIDE.md`, not the plan, not the library, not other tests or examples, not `package.json`.
- No new dependencies, no `npm install`. Node built-ins only.
- No git commits, pushes, branches or remotes. Leave your work in the working tree for review.

# How to work

1. Read both files completely. Then write a short plan in your own words: the milestones, the order of plan section 13, and the files you will create. Do not stop to ask for approval; continue.
2. Build **milestone 1** completely (plan sections 4 to 12) and make its tests pass before you start **milestone 2** (plan section 14). Inside milestone 2, follow the order of plan section 13, step 6.
3. Run the tests often, not only at the end:
   - `npm run build` once at the start; the spawned-run test imports the built package;
   - `npx vitest run test/examples/sophisticated.test.ts`;
   - `npm run typecheck:examples`;
   - at the end of each milestone, `npm test` (the whole repository suite must stay green).
4. Follow the plan's exact values: seeds, edits, the colleague's changes, decisions, ids, expected final rows. When the plan and the guide seem to disagree, follow the guide for library mechanics and the plan for the application's behavior, and record the disagreement in `GUIDE-GAPS.md`.
5. When stuck on a library behavior, write a tiny experiment under `examples/sophisticated/` (a script or a focused test) and observe it. Delete throwaway experiments before you finish.

# Non-negotiable rules for the code

- TypeScript with erasable syntax only (no `enum`, no constructor parameter properties, no `namespace`), `strict`, local imports with the `.ts` extension, and the package imported by name (`doltlite-workspace`, `doltlite-workspace/mapper`, `doltlite-workspace/hints`).
- SQL values always as parameters. Identifiers come only from code, never from input.
- Synthetic data only: no personal data in seeds, logs, commit messages or errors. No secrets anywhere.
- Every workspace and connection is closed on every path (`destroy`, `close`, `hints.stop()`). Never discard after a partial merge.
- Validate untrusted input (the JSON feeds, command-line flags) with allowlists before use.
- Never weaken a test, a check or an expected value to make it pass. If an expected value in the plan seems wrong, prove it with a minimal experiment, record it in `GUIDE-GAPS.md` under "plan issues", and only then adjust, saying why.
- Do not claim something works unless you ran it and saw it pass.

# Definition of done

- Every item of plan sections 9, 10 and 14 is implemented and tested, and every row of the coverage matrix (plan section 15) is used in the example or its test.
- `npx vitest run test/examples/sophisticated.test.ts`, `npm run typecheck:examples` and `npm test` all pass.
- `node examples/sophisticated/main.ts` runs and prints the conflict reports, decisions and integrity checks. If a Node 22.12 binary is on the PATH, also run it with `--experimental-strip-types`; if not, say so.
- `examples/sophisticated/README.md` is written as plan section 12 asks.
- `examples/sophisticated/GUIDE-GAPS.md` exists. It lists every gap and plan issue with the assumption you made and whether it held, or says "No gaps found" if there were none. This file is the main result of the experiment: be complete and honest, including small things you had to guess.

# Final report (your last message)

1. What you built: the files, and one line per milestone.
2. Test results as printed: counts for the example's tests and for `npm test`, plus `typecheck:examples`.
3. The coverage matrix of plan section 15: every row marked done, partial (with what is missing) or not done.
4. The gaps from `GUIDE-GAPS.md`, most important first, each with one line on its impact.
5. Deviations from the plan, and anything you could not finish or verify.
6. A confirmation that you read no file outside the allowed list. If you broke a reading rule by mistake, say exactly what you read and why.
