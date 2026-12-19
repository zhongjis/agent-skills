# Orchestration

[![Orchestration flow](diagrams/orchestration-flow.svg)](diagrams/orchestration-flow.html)

Open the [interactive diagram](diagrams/orchestration-flow.html) to trace the supervised PR path and standalone second opinions.

## What agents read

- **Skills** give methods that work on their own: `swarm-mind` for second opinions, `babysit-pr` for PR observation or authorized solo repair, and `land-pr-change` for dependent PRs. They keep shared steps in `SKILL.md` and branch-specific procedures in conditional `references/`. They do not grant delivery authority.
- **Mode and playbooks** route work by event. Only `orchestrate-mode` and `orchestrate-worker` have playbooks. Start [`/orchestrate-mode`](../skills/productivity/orchestrate-mode/SKILL.md) with agreed tasks. The mode holds authority, the brief and a table of events. An event selects one playbook: tickets, dispatch, supervise, publish, pull request, merge, settle or handoff. After a restart, reread live state and use the table again. Different tasks can be at different events.
- **Role contracts** belong to assigned workers and reviewers. `orch agent context` returns the shared bootstrap, the applicable contract and live assignment. Reviewers get their pinned range, scope and round. A fallback is read-only. The contract is shipped with `orch`, not offered in the normal skill catalog. Worker-only playbooks cover the task type (bug fix, refactoring, feature, investigation), verification and authorized publication.

[`orch`](../orch/AGENTS.md) reports facts and enforces guards; it never selects a playbook or schedules its steps. It manages Herdr terminals, Git worktrees and local [Beads](https://github.com/steveyegge/beads) records. Use `orch --skill` for the map and per-command help for syntax. See the [glossary](../skills/productivity/orchestrate-mode/GLOSSARY.md) and [ADR 0002](adr/0002-role-contracts-and-event-playbooks.md) for the boundaries.

## From agreement to delivery

1. **Define and dispatch.** Agree on outcomes and blocking order. The orchestrator imports agreed tickets or defines local task beads, with description, acceptance, design and an explicit required-skills list when needed. Each worker gets a checkout base and an independently recorded landing target. `--track` allows missing tickets to be created before import. A handoff moves ownership to one peer instead of making a worker.
2. **Use the task's stop line.** `dispatch` launches and briefs without supervision; workers stay local. `watch` supervises and authorizes reviewed publication, but the user merges. `auto` also permits a gated merge. A started task keeps its recorded mode even when the epic default changes.
3. **Review and authorize publication.** The worker verifies locally, reports its committed head and yields. An investigation reports `done` at its unchanged head without a commit and goes straight to settle. The orchestrator reviews the pinned branch and audits actual evidence before releasing publication. Workers handle authorized PR repairs and thread replies; local and PR watchers remain independent. Readiness and review fallback are tied to the task, PR, target and head.
4. **Merge and settle.** The gate reports checked facts, including the recorded mode and landing target. Only an authorized orchestrator performs the pinned merge. Settlement verifies published merge proof and accounts for cleanup. The project governs deployment proof at the merge SHA; green CI alone does not mean live delivery.

Blocking questions hold only the affected task. Briefs stay in **Needs you**, **Outcome**, **Risks** and **Checked** order. When all tasks settle the orchestrator reports `ALL WORK FINISHED`. Turning mode off ends delivery supervision, not running workers or already-open reviews.

## Standalone second opinions

[`swarm-mind`](../skills/productivity/swarm-mind/SKILL.md) distinguishes a code or plan review from an open question. A review uses a separate pinned checkout and one review bead per round. A council uses a detached checkout without a bead; later instructions point to the current private question. Closing the council deletes its question and keeps answers. The skill owns reviewer selection and judgment in both cases.
