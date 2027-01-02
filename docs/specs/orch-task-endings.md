# Task endings in orch and Herdr

- **Status:** Requirements settled with the User over four question rounds on 2027-01-01. Implementation approved on 2027-01-01.
- **Baseline:** `agent-skills` `39074a0`, `nix-config` `a4296982`
- **Amends when it lands:** [Manual mode and review scope](orch-manual-mode-and-review-scope.md) section 2.2 (the settle command), and the "Settlement" and "Settled" entries of the [orchestration glossary](../../orch/GLOSSARY.md).

## 1. Goal

Use the Beads status as the only task status, remove the extra results `orch` adds, and make Herdr show canceled and replaced tasks truthfully.

Anything `orch` or Beads already does well stays as it is and is not restated here.

## 2. Evidence

The Herdr app showed a session as "4 failed, 7/11 done". In truth 1 task was done and 10 had been replaced.

| What happened in past sessions | Tasks | What was recorded |
| --- | --- | --- |
| Replaced by another task | 11 | 5 as `failed`, 6 closed with no result |
| Handed to another session | 10 | Handed off, one of them also as `failed` |
| Canceled with nothing in its place | 0 | |

- `failed` was recorded six times, never for a failed attempt at the work.
- `blocked` was recorded twice. One of those tasks was later merged and released, and the other is still open. It was never an ending.
- `uncertain` was never recorded.
- Replacement is therefore the main case. Canceling uses the same command and is kept small.

Three defects follow from the missing ending:

- Herdr counts a task closed without a result as done.
- An epic with a replaced task never closes itself, because `orch` requires every task to have succeeded or been handed off.
- A task waiting on a canceled one may start, because Beads treats any closed task as finished.

## 3. Endings

Every ending closes the task in Beads.

| Ending | Command | How it is recorded |
| --- | --- | --- |
| Done | `orch task settle <task>` | As today |
| Canceled | `orch task cancel <task> --file <reason>` | Close reason and `ending=canceled` |
| Replaced | `orch task cancel <task> --replaced-by <new task>...` | Native `supersedes` links, close reason and `ending=replaced` |
| Handed off | `orch task handoff` | As today |

- `settle` loses `--result`, with no alias. Its landing checks and other options do not change.
- Under the existing lock, rewire dependencies first, then set `ending` and close with the reason in two ordered writes. Readers honor `ending` only on closed tasks. Rerun an interrupted cancel to finish it.
- A canceled or replaced task is not reopened. If the work is wanted again, a new task links to the old one.

## 4. Canceling and replacing

The command works on started and unstarted tasks. It refuses tasks with open children before writing. It closes the task and its open reviews and releases their agents. It keeps the worktree, branch and PR.

- **Replaced:** tasks in the same epic that waited on the old task now wait on all the new ones. The new tasks must exist and be open. `orch` adds the new dependencies before it removes the old ones.
- **Batch:** keep dependencies on the batch unchanged, even across epics. A canceled child puts the batch’s waiters on the broken list until the orchestrator removes the dependency. Follow replacement chains. An open or canceled endpoint holds waiters without listing them on replacement.
- **Canceled:** the waiting tasks are listed, and `orch` does not start them until the orchestrator fixes their dependencies.
- **Tasks in other epics** are only listed, never changed. The same start rule applies to them.

The response states facts and gives no instructions:

```json
{
  "task": "global-abc.2",
  "ending": "canceled",
  "broken_dependencies": [
    { "task": "global-abc.5", "title": "Publish the new settings page" }
  ],
  "kept": {
    "worktree": "/path/to/w-settings",
    "branch": "feat/settings",
    "prs": ["https://github.com/example/app/pull/12"]
  },
  "ticket": "https://linear.app/example/issue/ABC-12"
}
```

**Cleanup.** On canceled or replaced tasks, `orch task reap <task> --full <branch>` previews uncommitted files, unlanded commits and open PRs on the branch, including unrecorded ones.
It refuses a branch used as an open PR base or another open task’s target. Ownership checks still apply.
With `--confirm-discard`, it records current local and remote tips before closing PRs and deleting the worktree and branches.

**Epics.** `orch` follows Beads: an epic can close when all its tasks are closed. The extra check that each one succeeded is removed. The existing checks for open reviews and pending cleanup stay.

## 5. Orchestrator instructions

- The orchestrator may replace a task when the new tasks cover the same outcome, and tells the User afterward.
- Canceling needs the User's agreement in every mode. The reason quotes the User's words.
- When the User drops work that is partly done, the orchestrator first says what is already done and asks what to do with it.
- The orchestrator decides whether to keep or delete what a canceled or replaced task left behind, including its PR, without asking. This is an exception to the rule about asking before deleting data.

**Source ticket.** The orchestrator makes one status change with the tracker's own tool. It does not edit the description, comment or push from Beads, so other people's text stays intact.

| Case | Ticket change |
| --- | --- |
| Canceled | Canceled in Linear or Jira, "not planned" in GitHub. The User's agreement to cancel covers it. |
| Replaced by a task with its own ticket | Duplicate of that ticket |
| Replaced by tasks without a ticket | None. The new tasks finish it. |
| The ticket covers more than this task | None |

## 6. Herdr app

- Canceled and replaced tasks stay visible in gray with a neutral mark and the reason, or “Replaced by: <title>” on the card, in the detail and on the map.
- Canceled, replaced and handed-off tasks are left out of the progress count. The sidebar says, for example, "all done · 10 replaced".
- Count a batch’s children, not the parent. Exclude tasks closed without a known outcome from progress and name them separately, for example “all done · 10 closed”.
- The sidebar, panel, map and session list use one rule for the color and count of an ending. Endings are never red.
- Old `failed`, `blocked` and `uncertain` results on closed tasks show as plain "Closed". No old records are changed.

## 7. Acceptance

1. `settle --result` is rejected, and no help text, instruction or eval still uses it.
2. Canceling and replacing work on a started and an unstarted task, and give the recorded ending, links and response above.
3. After a cancel, a waiting task cannot start until its dependency is fixed. After a replacement with one and with two new tasks, it waits on all of them.
4. An interrupted replacement never lets a waiting task start early, and running it again finishes the work.
5. An epic with done and replaced tasks closes itself.
6. Cleanup without the flag deletes nothing. With it, the listed work is deleted and the commit ID is recorded. A worktree or branch that does not belong to the task is still refused.
7. Herdr tests cover each ending and the old results. A copy of the original session reads "all done · 10 replaced", and a real window capture confirms it.

The work touches `agent-skills` (`orch`, `orchestrate-mode`, glossary, `docs/orchestration.md`) and `nix-config` (the Herdr mods). The User's uncommitted Herdr edits must be preserved.
