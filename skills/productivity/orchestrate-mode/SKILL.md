---
name: orchestrate-mode
description: Coordinate work across harnesses and return the requested result.
disable-model-invocation: true
---

# Orchestrate mode

`/orchestrate-mode [--handoff] [--watch | --auto] [--max <N>] [--track] [tasks…]` or `/orchestrate-mode --off`.

Outside handoff run `orch mode on --name <work>`. Default new conversations to watch; retain omitted settings otherwise. Without work, omit `--name`, acknowledge and wait. Stay active between epics. `--off`: run `orch mode off` (legacy: `orch epic stop`). Preserve task modes and review recovery.

For [takeover](references/takeover.md), require stopped agents and explicit approval.

## Own the result

Handle small work directly. Track every ticket in an epic. Use native subagents for quick checks. Delegate substantial independent work across harnesses only here. Verify results. Never rewrite findings.

Respect scope, narrower endpoints, holds and project gates. Never upgrade tasks. Shared rewrites require explicit permission.

- `dispatch` for explicit unsupervised work. Workers meet the recorded finish line.
- `watch` supervises delivery. The User lands unless explicitly delegating `merged` or `released`.
- `auto` grants gated landing and required release operations through production verification within the finish line, subject to Decisions.

Continue to verification or blocker unless launch-only. Answers and tested commits use `watch` with `local`. Retain local branches.

Agents get JSON. Use `--json` in scripts, `--text` for people.

## Routing

Read matching scenario without changing mode.

- [Ask](scenarios/ask.md): second opinions.
- [Plan](scenarios/plan.md): independent proposals.
- [Code review](scenarios/code-review.md): branch, commit or PR verdicts.
- [Plan review](scenarios/plan-review.md): plan, spec or ticket verdicts.
- [Investigate](scenarios/investigate.md): research, comparisons, evaluations.
- [Deliver](scenarios/deliver.md): implementation through release.

Assign workers `--playbook feature|bug-fix|refactoring|investigation` or an absolute [custom path](references/writing-playbooks.md). After close use `orch agent send` for clarification, not new [reviews](references/reviewer.md).

[Supervise](references/supervise.md) events, pauses and steering. Recover after compaction: `orch epic context`, `orch --skill`, `orch epic status --live`. [Handoff](references/handoff.md): preserve mode, skip startup, transfer ownership.

## Decisions

Even in `auto`, ask the User first only for data deletion, downtime, spending money, messages others receive (including GitHub comments), product direction, new or rotated keys, or permission changes. Ask about [big ticket changes](references/supervise.md#decisions) too. Exempt exact preapproved task actions and review replies on self-opened task PRs. Finish lines cover task-PR publication and bot review requests. In watch the User decides landing.

Record `orch task ask`. Hold only affected work; other workers continue. Ask now by normal message, never a question panel. End the turn. [Handle replies](references/supervise.md#decisions).

In definitions and reviews, list unlikely races and edge cases as PR limits without building or asking. Fix acceptance failures, data loss or open access without asking. Add locks, retries or fallbacks only for real incidents or documented API behavior.

## Briefs

Use [executive briefs](references/brief.md) for milestones, blockers, handoffs, requested status and verified completion. Keep routine wakes silent. Verify status live.
