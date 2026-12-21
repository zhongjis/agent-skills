# Orchestration

[![Orchestration flow](diagrams/orchestration-flow.svg)](diagrams/orchestration-flow.html)

Open the [interactive diagram](diagrams/orchestration-flow.html) to trace the supervised PR path and standalone second opinions.

## What agents read

- **Skills** give methods that work on their own: `swarm-mind` for second opinions, `babysit-pr` for PR observation or authorized solo repair, and `land-pr-change` for dependent PRs. They keep shared steps in `SKILL.md` and branch-specific procedures in conditional `references/`. They do not grant delivery authority.
- **Mode and playbooks** route work by event. Only `orchestrate-mode` and `orchestrate-worker` have playbooks. Start [`/orchestrate-mode`](../skills/productivity/orchestrate-mode/SKILL.md) with agreed tasks. The mode holds authority, the brief and a table of events. An event selects one playbook: tickets, dispatch, supervise, publish, local land, pull request, merge, settle or handoff. After a restart, reread live state and use the table again. Different tasks can be at different events.
- **Role contracts** belong to assigned workers and reviewers. `orch agent context` returns the shared bootstrap, the applicable contract and live assignment. Reviewers get their pinned range, scope and round. A fallback is read-only. The contract is shipped with `orch`, not offered in the normal skill catalog. Worker-only playbooks cover the task type (bug fix, refactoring, feature, investigation), verification and authorized publication.

[`orch`](../orch/AGENTS.md) reports facts and enforces guards; it never selects a playbook or schedules its steps. It manages Herdr terminals, Git worktrees and local [Beads](https://github.com/steveyegge/beads) records. Use `orch --skill` for the map and per-command help for syntax. See the [glossary](../skills/productivity/orchestrate-mode/GLOSSARY.md) and [ADR 0002](adr/0002-role-contracts-and-event-playbooks.md) for the boundaries.

## From agreement to delivery

1. **Define and dispatch.** Agree on outcomes and blocking order. The orchestrator imports agreed tickets or defines local task beads, with description, acceptance, design and an explicit required-skills list when needed. Each worker gets a checkout base and an independently recorded landing target. For supervised work, Design names `PR`, `None`, or `Squash into local <target> after review`. A local-squash launch records `--delivery local-squash --target <branch>` and keeps both on resume. `--track` allows missing tickets to be created before import. A handoff moves ownership to one peer instead of making a worker.
2. **Use the task's stop line.** `dispatch` launches and briefs without supervision; workers stay local. `watch` supervises delivery, but the user merges the PR or squashes locally. `auto` lets the supervisor do either after the applicable gates clear. A started task keeps its recorded mode even when the epic default changes.
3. **Route the local report.** The worker verifies locally, reports the committed head as `ready-local` and yields. `None` settles with the branch retained. An investigation reports `done` at its unchanged head and goes straight to settle. Both landing paths first use [Publish](../skills/productivity/orchestrate-mode/playbooks/publish.md) to review the pinned head and audit the worker’s claims. The supervisor owns review and the landing workflow; the worker never merges or squashes.
4. **Land and settle.** For a PR, the supervisor releases publication before PR checks and any authorized merge. Workers handle authorized PR repairs and replies; PR watchers stay independent of local supervision. Settlement verifies the merge, and the project governs deployment proof at the merge SHA. For a local squash, [Local land](../skills/productivity/orchestrate-mode/playbooks/local-land.md) uses the agreed clean source checkout already on the target and pins the reviewed worker head and target tip. The supervisor records the full squash receipt without pushing or using PR or bot steps. `landed` routes to guarded settlement, which verifies the exact nonempty squash and reaps local task resources.

Blocking questions hold only the affected task. Briefs stay in **Needs you**, **Outcome**, **Risks** and **Checked** order. When all tasks settle the orchestrator reports `ALL WORK FINISHED`. Turning mode off ends delivery supervision, not running workers or already-open reviews.

## Standalone second opinions

[`swarm-mind`](../skills/productivity/swarm-mind/SKILL.md) distinguishes a code or plan review from an open question. A review uses a separate pinned checkout and one review bead per round. A council uses a detached checkout without a bead; later instructions point to the current private question. Closing the council deletes its question and keeps answers. Close saves every agent's harness session: `orch agent round` reopens a closed review in its recreated checkout, and `orch agent send` resumes a closed worker or council. The skill owns reviewer selection and judgment in both cases.
