# Orchestration

How agents in this repository plan work, hand it to other agents, review it and land it. This page is for people; the skills and `orch --skill` are the agent-facing source of truth and win on any detail.

[![Orchestration flow](diagrams/orchestration-flow.svg)](diagrams/orchestration-flow.html)

Open [`diagrams/orchestration-flow.html`](diagrams/orchestration-flow.html) for the interactive diagram with sources.

## Pieces

| Piece | Kind | Owns |
| --- | --- | --- |
| [`orchestrate-mode`](../skills/productivity/orchestrate-mode/SKILL.md) | Skill, user-invoked (`/orchestrate-mode`) | Delivering agreed tasks: intake, dispatch, supervision, review, merge, settlement, and the briefs you read |
| [`swarm-mind`](../skills/productivity/swarm-mind/SKILL.md) | Skill, user- or model-invoked | Second opinions from other agents on code and plan reviews, and open-question consults |
| [`orchestrate-worker`](../skills/productivity/orchestrate-worker/SKILL.md) | Skill, loaded by dispatched agents | The standing contract for every worker (`w-`) and reviewer (`r-`) |
| [`orch`](../orch/AGENTS.md) | CLI (`orch --skill` prints its guide) | Host mechanics: terminals, Git worktrees, beads, model discovery, guards and exit codes |
| [beads (`bd`)](https://github.com/steveyegge/beads) | Local issue database | The system of record: session epics, task beads, review beads, report and event comments |
| Herdr (`hc`) | Terminal host | Hidden agent terminals; only `orch` talks to it ([ADR 0001](adr/0001-orch-thin-host-wrapper.md)) |

Skills decide; `orch` executes. `orch` rebuilds state from its records and tools, so nothing lives only in an agent's memory. It finds the open session epic by the caller's terminal; no session exports are needed. Each verb's `--help` shows only its own flags, `--json` returns one JSON result, and a refusal names a stable error code and the next command to run. Vocabulary (epic, task bead, orchestrator mode, council, report, brief) is defined in the [orchestration glossary](../skills/productivity/orchestrate-mode/GLOSSARY.md).

## Life of a task

1. **Plan.** You and the agent agree on tasks, their scope and blocking order, usually with `to-spec` and `to-tickets`.
2. **Start a session.** `/orchestrate-mode [--watch | --auto] [--max N] [--track]` runs `orch epic start --name <slug>` with `--mode watch` or `--mode auto` when requested, which opens or reuses a session epic, turns orchestrator mode on and marks your pane `[o]`. The epic records the default task mode (`dispatch` if omitted), the working-agent cap and tracking settings. `--source <ref>` records the planning source at epic creation.
3. **Intake.** Each agreed task becomes a task bead with a description, acceptance criteria and design notes: `orch task import` pulls a tracker ticket, `orch task add` defines ad-hoc work. Both accept `--mode dispatch|watch|auto` when the request names a task mode.
4. **Dispatch.** `orch agent start worker` claims the bead, creates a worktree and branch, and launches a hidden worker agent. Worker start records the task's override or the epic's current default; later epic changes do not affect started tasks. It records the PR landing branch separately from the checkout base. `orch epic status` shows each task's mode and active PRs on recovery. For `dispatch`, the orchestrator reports the dispatch without supervising.
5. **Work.** The worker plans, implements and verifies inside its worktree, then writes a report comment on its bead (`orch agent report --kind ready-local`) and ends its turn. Workers never type into your terminal.
6. **Review locally.** Under supervision, the orchestrator runs `swarm-mind`'s review loop on the branch and prefers a reviewer from a different model family. It reads findings with `orch agent result <name> --json`, acknowledges each handled report with `orch task ack <review> --report <id>`, sends valid ones back to the worker (`orch agent send <worker>`), and repeats at most once more.
7. **Publish.** After a claims audit, the orchestrator lets the worker push and open the PR.
8. **Bot review and CI.** Use `orch gh watch pr --task <task>` for one active PR. For several on one task, run `orch gh watch pr <url>` per PR. Findings go back to the worker for at most two bot rounds.
9. **Merge.** The orchestrator reads the task mode from `orch task show <task> --json`. For `auto`, it merges once `orch task gate` reports `ok` and the project and orchestrator gates (plans, bot timeouts, claims) close; `orch` itself never merges. For `watch`, it reports the verified PR and leaves the merge to you.
10. **Settle.** On merge, the PR watcher returns the merge SHA. Use `orch gh watch commit <merge-sha>` for Actions. The orchestrator verifies delivery through the project's instructions and skills, then supplies evidence to `orch task settle`. Settlement verifies the merge and cleans up task resources.
11. **Finish.** When every task is settled it prints `ALL WORK FINISHED` and a summary. Orchestrator mode stays on until `/orchestrate-mode --off`, `/clear` in Claude, or `/new` in Pi. Workers keep running unsupervised with their recorded modes. The epic closes when the last child closes with mode off.

A question only you can answer holds its task with `orch task ask` while other tasks keep moving. `orch task answer` accepts the open question ID or its matching panel comment ID. A bare `--handoff` transfers work to a plain peer in a new tab. Add `--track`, `--watch` or `--auto` for a peer orchestrator.

## Second opinions

`swarm-mind` prefers another model family for reviews. If none is available, it confirms the fallback and keeps that reviewer across rounds. For a council, avoid the family of whoever already investigated. Name another investigator with `--author <agent>`. If nobody investigated, mix the caller’s model with another family when convening a council. Both starts accept `--confirm-same-model-family` for a deliberate same-family choice; `orch agent ls` shows the recorded choice.

| Need | Command | Records |
| --- | --- | --- |
| Review a code change or a plan | `orch agent start reviewer` / `result` / `round` / `close` ([run-reviews](../skills/productivity/swarm-mind/references/run-reviews.md)) | A review bead per round. Reviewer start joins the open session epic or creates a review-only epic, which closes when its last review closes. |
| Ask an open question, such as a repo audit | `orch agent start council` / `watch` / `result` / `send` / `close` ([run-consults](../skills/productivity/swarm-mind/references/run-consults.md)) | None in beads; answers are files under `orch`'s state directory |

Councils create no epic or bead but share the active epic's working-agent cap with workers and reviewers. Both pin the target to a commit in a detached checkout, so the reviewer or council cannot see or change your uncommitted work. Outside a supported host, `swarm-mind` falls back to the harness's own agents.

## Where to look next

- Agent workflow detail: the [`orchestrate-mode` references](../skills/productivity/orchestrate-mode/references/).
- Commands, flags and exit codes: `orch --skill`, `orch <noun> --help`.
- Why the split looks like this: [ADR 0001](adr/0001-orch-thin-host-wrapper.md).
- Current mode contract: [Epic modes and task authority](specs/orch-epic-modes.md).
- Design history: [`docs/specs/`](specs/); specs record decisions at a point in time and may name retired skills.
