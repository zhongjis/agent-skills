# Investigation

**Entry:** The assigned outcome is an answer, not a change. Load `research`; add `diagnosing-bugs` for runtime behavior.

1. Stay read-only: no commits, pushes or PRs. Write the answer to a file outside the worktree.
2. Cite every claim with a file:line you read or a command you ran. For a decision, give the options, a tradeoffs table and a recommendation.
3. A needed code change is a finding, not work: record it as a follow-up or a proposed next task.

**Stop:** Write a short report that cites the answer file's path, then run `orch agent report --kind done --head <unchanged worktree HEAD> --file <report>`. Skip `ready-local` and `references/publish.md`.
