# Task endings

**Entry:** Cancel, replace or clean up retained work. For delivery use [Settle](settle.md).

- **Cancel:** Get the User’s agreement in every mode. If the User drops partly completed work, first say what is already done and ask what to do with it. Quote the User’s words in the reason file: `orch task cancel <task> --file <reason>`.
- **Replace:** When new open tasks cover the same outcome, replace without asking and tell the User afterward. Run `orch task cancel <task> --replaced-by <new-task>`; repeat `--replaced-by <new-task>` for each successor.

Resolve `broken_dependencies` before starting those tasks. Other epics’ edges stay unchanged. A replaced child holds waiters without listing them until all successors are Done. If a child or successor is canceled, remove the waiter’s batch dependency to release it. Link new work instead of reopening.

## Retained resources

For canceled or replaced tasks only, decide what to discard without further approval. Preview with `orch task reap <task> --full <branch>`; inspect files, unlanded commits and open PRs, even unrecorded ones. Repeat with `--confirm-discard` to delete the listed work and close PRs. Respect ownership and landing branch refusals. Tell the User what was kept or discarded.

## Source ticket

Leave a ticket that covers more than this task unchanged. Otherwise use the tracker’s own tool for at most one status change. Leave descriptions and comments intact; never push changes from Beads.

| Case | Status |
| --- | --- |
| Canceled | Canceled in Linear or Jira; not planned in GitHub. The agreement to cancel covers this. |
| Replaced by a task with its own ticket | Duplicate of that ticket. |
| Replaced by unticketed tasks | Unchanged; the new tasks finish it. |
