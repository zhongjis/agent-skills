# Verify and report

**Entry:** Start checks or prepare an assignment report.

1. Follow written repository rules first. Otherwise, while working on each change or repair, run named focused tests, affected importers, touched lint/type checks and one test per affected service boundary. Serialize checks and rebuilds. Keep hooks enabled. Before merge CI runs the full set once; never duplicate locally unless the User asks. Without CI, incorporate latest target and run the full set once on the final commit. The gate reuses that result without rerunning. Read background checks through exit.
2. Report failures reproduced on base as unrelated (“failed locally, not seen in CI” in PRs). If hooks block commits, report `blocked` with base evidence. Never skip named tests or hooks.
3. Exercise named surfaces. For visual targets index real-browser before/after screenshots by target; pin after evidence to the reported head following production changes. Cite screenshots and long answers outside the worktree; attach required captures with `before-and-after`.
4. Rerun checks invalidated by changed files or consumed builds, or mark earlier heads stale. Report exact commands, checked SHAs, original exits, outputs, failures, fixes and retained resources.
5. Draft result and evidence and run `orch agent report --kind <kind> --head <sha> --file <path>`. Include PR identity when published. On refusal inspect `orch task show <task> --json`; report the mismatch. If unavailable, say the comment could not be written.

**Stop:** Dispatch and planned tasks continue past progress. Yield on review requests, completion or escalation. Other supervised workers yield every milestone.
