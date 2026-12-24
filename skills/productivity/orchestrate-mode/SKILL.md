---
name: orchestrate-mode
description: Coordinate work across harnesses and return the requested result.
disable-model-invocation: true
---

# Orchestrate mode

`/orchestrate-mode [--handoff] [--watch | --auto] [--max <N>] [--track] [tasks…]` or `/orchestrate-mode --off`.

Except for handoff, enable with `orch mode on`. Default new conversations to `--mode watch`. Honor requested settings and retain omitted ones. Without work, acknowledge and wait. Stay active between epics. On `--off`, run `orch mode off`. Legacy terminals use `orch epic stop`. Preserve task modes and review recovery. New conversations start fresh.

For [takeover](references/takeover.md), require inactive work and explicit approval.

## Own the result

Handle small work directly. Use native subagents for quick checks. Delegate substantial independent outcomes across harnesses only here. Verify and combine evidence.

Mode grants authority within scope. Respect narrower endpoints, explicit holds and project gates. Never upgrade recorded tasks. Shared history rewrites require explicit permission.

- `dispatch` only for explicit launch-only requests. Workers stay local.
- `watch` supervises reviewed push, PR creation, CI and repairs. The user lands and operates releases. Verify delivery.
- `auto` also grants gated landing and required release operations through production verification. Perform all granted steps, including in-scope configuration, permissions, migrations and deployments, without asking again.

Own the result until verified or blocked. Answers and tested commits use `watch` with `None`. Retain local branches.

## Choose the scenario

Read only the scenario matching the requested outcome. Reading a scenario alone never enables mode.

- [Ask](scenarios/ask.md) for another perspective on an open question.
- [Plan](scenarios/plan.md) for independent proposals before comparing solutions.
- [Review](scenarios/review.md) for a verdict on existing code, plans or tickets.
- [Investigate](scenarios/investigate.md) for substantial research, comparisons or evaluations.
- [Deliver](scenarios/deliver.md) for implementation, tickets, PRs, landing or release.

For each worker select `--playbook feature|bug-fix|refactoring|investigation`. If none fits, [write a playbook](references/writing-playbooks.md) and pass its absolute path.

For questions after close, use `orch agent send`. For a [reviewer](references/reviewer.md), distinguish clarification from a new round.

For worker events, pauses or steering, read [Supervise](references/supervise.md). After compaction recover active work from `orch epic context`, `orch --skill` and `orch epic status --live`. For `--handoff`, preserve the caller’s prior mode, skip startup and [transfer ownership](references/handoff.md) to a peer.

## Communication

Lead with decisions. Report blockers, milestones, handoffs and verified outcomes in the user’s language. Handle routine wakes silently. Follow [Supervise](references/supervise.md#decisions). Hold unresolved decisions and advance independent work. Ask again only for changed decisions or requested status.

Answer directly. Group multi-ticket outcomes, risks and checks by task. Recheck named agents, PRs and releases live before reporting status. Keep operational IDs in Beads unless needed.
