# Orchestration

[![Orchestration flow](diagrams/orchestration-flow.svg)](diagrams/orchestration-flow.html)

Open the [interactive diagram](diagrams/orchestration-flow.html) to trace the supervised PR path and standalone second opinions.

## Choose who owns the work

`/orchestrate-mode` activates cross-harness delegation for the conversation. With no task, it waits. Handle small changes directly and use native subagents for bounded exploration. Delegate tickets, evaluations and substantial investigations to workers. Start the terminal's epic when dispatching the first worker.

Both [orchestrate-mode](../skills/productivity/orchestrate-mode/SKILL.md) and [swarm-mind](../skills/productivity/swarm-mind/SKILL.md) require explicit invocation. For independent judgment the orchestrator reads the swarm-mind file at the absolute path printed by `orch --skill`. This works across separate Nix store paths.

## What counts as finished

Choose the endpoint from the request. For a question, check and combine the findings. For a local fix, return the tested worker commit. Only an explicit request to leave workers running ends after confirmed launch. The [evaluation](evals/orchestration-outcomes.md) explains the choice.

[Delegate](../skills/productivity/orchestrate-mode/references/delegate.md) owns common startup, assignment and collection. [Delivery](../skills/productivity/orchestrate-mode/references/delivery.md) adds software-specific planning and release decisions inside the mode. Independent opinions use swarm-mind.

The CLI still defaults to dispatch when the mode flag is omitted. Start a new epic with `--mode watch` unless another default was requested. Without a GitHub origin, use a dispatch epic for local work and preserve supervision with explicit task modes. Stop for unsupported PR workflows or caps. Apply task overrides at add or import. Use `--mode dispatch` for launch only. Keep recorded modes on existing work.

## What agents read

- The orchestrator consults [references](../skills/productivity/orchestrate-mode/references/) as work changes. Project instructions govern delivery.
- The orchestrator selects `feature`, `bug-fix`, `refactoring` or `investigation` at worker launch. When none fits, [write a playbook](../skills/productivity/orchestrate-mode/references/writing-playbooks.md) for that assignment. The playbook names engineering methods.
- `orch agent context` supplies the shared contract, one role and the live assignment. Workers receive the saved playbook text and absolute paths to verification and publication references. Reviewers receive the method in their brief, pinned range, scope and round. Councils receive a private question and their own contract without Beads.
- The [CLI](../orch/AGENTS.md) manages Herdr terminals, Git worktrees and local Beads records. It enforces guards and leaves workflow decisions to the caller.

```sh
orch agent start worker --task "$task" --base main --playbook bug-fix
orch agent start worker --task "$evaluation" --base main --playbook /tmp/orch/evaluation.md
```

A restart without `--playbook` reuses the saved text, even after the custom file disappears. To switch harnesses, preserve notes and close the old worker before starting the same task with the new harness. The new conversation inherits the assignment and checkout.

## From agreement to delivery

1. **Define and dispatch.** Agree on outcomes and blocking order. The orchestrator imports agreed tickets or defines local task beads, with description, acceptance and design. Each worker gets a checkout base and an independently recorded landing target. For supervised work, Design names `PR`, `None`, or `Squash into local <target> after review`. A local-squash launch records `--delivery local-squash --target <branch>` and keeps both on resume. `--track` allows missing tickets to be created before import. A handoff moves ownership to one peer instead of making a worker.
2. **Use the task's stop line.** `dispatch` launches and briefs without supervision; workers stay local. `watch` supervises delivery, but the user merges the PR or squashes locally. `auto` lets the supervisor do either after the applicable gates clear. A started task keeps its recorded mode even when the epic default changes.
3. **Route the local report.** The worker verifies locally, reports the committed head as `ready-local` and yields. `None` settles with the branch retained. For an investigation, read the artifact behind `done`, check the claims and settle verified findings. Return a synthesis with any gaps. Both landing paths first use [Review before delivery](../skills/productivity/orchestrate-mode/references/review-before-delivery.md) to review the pinned head and audit the worker’s claims. The supervisor owns review and the landing workflow; the worker never merges or squashes.
4. **Land and settle.** For a PR, the supervisor releases publication before PR checks and any authorized merge. Workers handle authorized PR repairs and replies; PR watchers stay independent of local supervision. Settlement verifies the merge, and the project governs deployment proof at the merge SHA. For a local squash, [Local land](../skills/productivity/orchestrate-mode/references/local-land.md) uses the agreed clean source checkout already on the target and pins the reviewed worker head and target tip. The supervisor records the full squash receipt without pushing or using PR or bot steps. `landed` routes to guarded settlement, which verifies the exact nonempty squash and reaps local task resources.

Blocking questions hold only the affected task. Report decisions, meaningful changes and verified results. Handle routine wakes and repeated reports silently. Turning mode off ends delivery supervision, not running workers or already-open reviews.

## Standalone second opinions

[`swarm-mind`](../skills/productivity/swarm-mind/SKILL.md) distinguishes a code or plan review from an open question. A review uses a separate pinned checkout and one review bead per round. A council uses a detached checkout without a bead; later instructions point to the current private question. Closing the council deletes its question and keeps answers. When the harness supplies a resume label, close saves the session. `orch agent round` reopens a closed review in its recreated checkout, and `orch agent send` resumes a closed worker or council. The skill owns reviewer selection and judgment in both cases.

## Resume a worker conversation

Use `orch agent send` with the saved worker name. On an inactive bead, the command warns and resumes the conversation without changing task status or granting write authority. If settlement removed the checkout, the CLI restores an empty directory at the original worker path so the harness can find its conversation. It does not recreate the branch. Closing the agent removes the directory only if it is still the same empty directory. A missing resume label or ambiguous assignment prevents automatic recovery.
