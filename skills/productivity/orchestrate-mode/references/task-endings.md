# Task endings

**Entry:** Work may be dropped or replaced, or a canceled or replaced task has resources left behind. For successful delivery use [Settle](settle.md).

- **Cancel:** Get the User’s agreement in every mode. If the User drops partly completed work, first say what is already done and ask what to do with it. Quote the User’s words in the reason file: `orch task cancel <task> --file <reason>`.
- **Replace:** When new open tasks cover the same outcome, replace without asking and tell the User afterward. Run `orch task cancel <task> --replaced-by <new-task>`; repeat `--replaced-by <new-task>` for each successor.

Check `broken_dependencies` in the response. Resolve each reported dependency before starting its task; other epics’ edges are not changed by `cancel`. To resume the old outcome later, create a linked task rather than reopening the old one.

## Retained resources

Decide what to keep or discard, including any PR, without further approval. This is the deletion exception for canceled and replaced tasks. To discard, preview with `orch task reap <task> --full <branch>`; inspect the uncommitted files, unlanded commits and open PR it reports. Repeat with `--confirm-discard` to delete the listed work and close the PR. Respect ownership refusals. Tell the User what was kept or discarded.

## Source ticket

Leave a ticket that covers more than this task unchanged. Otherwise use the tracker’s own tool for at most one status change. Leave descriptions and comments intact; never push changes from Beads.

| Case | Status |
| --- | --- |
| Canceled | Canceled in Linear or Jira; not planned in GitHub. The agreement to cancel covers this. |
| Replaced by a task with its own ticket | Duplicate of that ticket. |
| Replaced by unticketed tasks | Unchanged; the new tasks finish it. |
