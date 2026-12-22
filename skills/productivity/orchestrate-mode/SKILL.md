---
name: orchestrate-mode
description: Coordinate work across harnesses and return the requested result.
disable-model-invocation: true
---

# Orchestrate mode

`/orchestrate-mode [--handoff] [--watch | --auto] [--max <N>] [--track] [tasks…]` or `/orchestrate-mode --off`.

Stay active across requests. On `--off`, stop an active epic with `orch epic stop` and exit mode. Running workers keep their task modes. Resume open reviews through swarm-mind. Claude `/clear` and Pi `/new` also end mode. Without agreed work or handoff, retain requested defaults, acknowledge and wait. Defer infrastructure until needed.

## Own the result

Handle small work directly. Use native subagents for quick tracing, lookups and result checks. Delegate substantial independent outcomes across harnesses. Keep cross-harness delegation here. Verify evidence and combine findings into one answer.

Only an explicit launch-only request ends after confirmed dispatch. Otherwise stay responsible until the requested result is verified or a real decision blocks progress. An answer or tested commit uses `watch` with deliverable `None`. Leave the commit on the worker branch. Publishing, squashing, deployment and shared rewrites require applicable authority. Never upgrade an existing task's recorded mode.

## Choose the workflow

- For independent opinions, read the installed `swarm-mind/SKILL.md` at the absolute path in `orch --skill`. Use reviewers for pinned artifacts and councils for open questions.
- For investigations and comparisons, read [Delegate](references/delegate.md). For implementation, tickets, PRs, landing or release, read [Delivery](references/delivery.md). Both use the same worker launch rules.
- Before launching a worker, select `--playbook feature|bug-fix|refactoring|investigation`. When none fits, [write a playbook](references/writing-playbooks.md) and pass its absolute path.
- For worker events, pauses, recovery or steering, read [Supervise](references/supervise.md). After compaction recover active work from `orch epic context`, `orch --skill` and `orch epic status --live`.
- For `--handoff`, preserve the caller’s prior mode, skip startup and [transfer ownership](references/handoff.md) to a peer.

## Communication

Lead with new user decisions. Report material blockers, meaningful milestones, ready handoffs and verified outcomes in the user's language. Handle quiet wakes, duplicate blockers and routine operations silently. Follow [Supervise](references/supervise.md#decisions) for user decisions. Keep unresolved decisions on hold and advance independent work. Ask again only when the decision changes or the user requests status.

Answer ordinary questions directly. For multi-ticket work or requested status, group outcomes, risks and checks by task. Recheck named agents, PRs and releases live before reporting status. Keep operational IDs in Beads unless needed for action.
