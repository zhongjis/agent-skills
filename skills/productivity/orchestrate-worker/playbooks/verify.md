# Verify and report

**Entry:** Start checks or prepare an assignment report.

1. Run named focused tests, including importers of affected modules, and touched-package lint and type checks. Run one check at a time; do not overlap checks and rebuilds. Keep hooks running. Run the named broad check once before publication; a required background check must finish and be read through exit.
2. If a named check also fails on base, continue and report it as unrelated (in the PR body: “failed locally, not seen in CI”). If a hook prevents commit, report `blocked` with base evidence. Never skip or disable a named test or its hook.
3. Exercise the named real surfaces. For a visual target, capture real-browser before/after screenshots, index them by target, and pin the after evidence to the reported head after the last production commit. Cite screenshot and long-answer paths outside the worktree; attach captures to the PR with `before-and-after` if required.
4. A commit stales checks covering changed files, including consumed builds. Rerun invalidated named checks or mark the earlier head stale. Report exact commands, checked SHAs, original exit codes, saved outputs, failures and fixes. Include intentional retained resources.
5. Draft result and evidence and run `orch agent report --kind <kind> --head <sha> --file <path>`. Include PR identity when published. On refusal inspect `orch task show <task> --json`; report the mismatch. If unavailable, say the comment could not be written.

**Stop:** Reported the milestone; end the turn with the head (and PR URL if applicable).
