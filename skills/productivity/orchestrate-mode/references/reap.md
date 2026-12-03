# Reap

Reap every settled task; stopping a terminal alone leaves browsers and daemons.

- **Retained task:** `orch worker reap <task> --keep-agent` stops owned browser resources and the worker's leftover dev servers (marked TCP listeners) while preserving terminal and worktree. Leftovers are processes that inherited the worker's `ORCH_BEAD`; your own processes in the worktree are never touched. Only a confirmed non-Codex agent receives `hibernate=ok`; an unknown kind or Codex remains unlabelled.
- **Closed task:** after successful settlement, `orch worker reap <task> --full <branch>`. For non-merge evidence append `--keep-remote`; use `--ported <checkout>` only with an actual port destination. Full cleanup is guarded against unpushed or unmerged commits and includes sibling branches from split PRs. List every retained branch in Risks.
- **Reviewer:** `orch reviewer close <review>` removes only its own detached worktree, terminal and browser namespace, never the worker checkout.
- Commands record their own reaping. On refusal or uncertain effects inspect, preserve PR/worktree/evidence and report the blocker; never bypass guards by hand: no `bd close --force`, `git worktree remove` or `git branch -D` in place of `orch task settle` or `orch worker reap`.
