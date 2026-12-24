# Orchestration

[![Orchestration flow](diagrams/orchestration-flow.svg)](diagrams/orchestration-flow.html)

Open the [interactive diagram](diagrams/orchestration-flow.html) to trace the supervised PR path and standalone second opinions.

## Choose who owns the work

`/orchestrate-mode` activates cross-harness delegation for the conversation. With no task, it waits. Handle small changes directly and use native subagents for bounded exploration. Delegate tickets, evaluations and substantial investigations to workers. Start a work epic when dispatching the first worker.

Only explicit invocation enables [orchestrate-mode](../skills/productivity/orchestrate-mode/SKILL.md). Reading a scenario or reference leaves mode unchanged. See [ADR 0004](adr/0004-orchestration-responsibilities.md) and the [glossary](../orch/GLOSSARY.md).

## What counts as finished

Choose the endpoint from the request. For a question, check and combine the findings. For a local fix, return the tested worker commit. Only an explicit request to leave workers running ends after confirmed launch. The [evaluation](evals/orchestration-outcomes.md) explains the choice.

Choose a [scenario](../skills/productivity/orchestrate-mode/scenarios/) by the result you need.

| Request | Scenario | Collaborator |
| --- | --- | --- |
| “What does another model think?” | Ask | Council |
| “Design an alternative independently.” | Plan | Council working without the first draft |
| “Check this plan or code.” | Review | Reviewer of a pinned version |
| “Compare these three implementations.” | Investigate | Workers using comparable evidence |
| “Fix it and open a PR.” | Deliver | Worker with a selected playbook |

[Conversation mode](adr/0005-conversation-ownership.md) persists independently of tracked work. Use `orch mode on --mode watch` for supervised work, `orch mode status` to inspect settings and `orch mode off` to disable coordination. A new epic inherits saved settings. Legacy terminals default to dispatch.

Record agreed phases before settlement. Once all tasks and reviews are closed and required cleanup succeeds, the work epic closes. Use `orch epic history` to find completed work and `orch epic start --name fix --related <epic>` for a later related request. Herdr can retire and resume the thread independently.

Start a new epic with `--mode watch` unless another default was requested. Without a GitHub origin, use a dispatch epic for local work and preserve supervision with explicit task modes. Stop for unsupported PR workflows or caps. Pin mode and `--delivery none|pr|local-squash` at task add or import. Use `--mode dispatch` for launch only. Keep recorded modes on existing work.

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
2. **Use the task's stop line.** `dispatch` launches and briefs without supervision; workers stay local. `watch` supervises delivery, but the user merges the PR or squashes locally. For GitHub implementation, explicit `--watch` and `--auto` include reviewed publication and CI repairs unless the user limits delivery. `auto` also grants gated landing and required operator actions through production verification without further permission. Mandatory approvals and unresolved loss risks still hold delivery. Each task keeps its recorded mode and endpoint when defaults change.
3. **Route the local report.** The worker verifies locally, reports the committed head as `ready-local` and yields. `None` settles with the branch retained. For an investigation, read the artifact behind `done`, check the claims and settle verified findings. Return a synthesis with any gaps. Both landing paths first use [Review before delivery](../skills/productivity/orchestrate-mode/references/review-before-delivery.md) to review the pinned head and audit the worker’s claims. The supervisor owns review and the landing workflow; the worker never merges or squashes.
4. **Land and settle.** For a PR, the supervisor releases publication before PR checks and any authorized merge. Workers handle authorized PR repairs and replies; PR watchers stay independent of local supervision. Settlement verifies the merge, and the project governs deployment proof at the merge SHA. For a local squash, [Local land](../skills/productivity/orchestrate-mode/references/local-land.md) uses the agreed clean source checkout already on the target and pins the reviewed worker head and target tip. The supervisor records the full squash receipt without pushing or using PR or bot steps. `landed` routes to guarded settlement, which verifies the exact nonempty squash and reaps local task resources.

Blocking questions hold only the affected task. Report decisions, meaningful changes and verified results. Handle routine wakes and repeated reports silently. Turning mode off ends delivery supervision, not running workers or already-open reviews.

## Recover conversations and work

Resume the same conversation to continue with its settings. To move an inactive work epic to another conversation, follow the [takeover procedure](../skills/productivity/orchestrate-mode/references/takeover.md). Active work cannot transfer. Existing assignments keep their recorded authority. A conversation can recover its previous work history even after a transfer.

A council works on a detached snapshot without a bead. Close deletes the private question and retains the answers. A reviewer uses one bead per round. With mode off, `orch epic context` lists open reviews. Read each brief, range, notes and events with `orch task show <review> --json` and findings with `orch agent result <name> --json`. Leave delivery supervision off.

When a harness supplies a usable session label, `orch agent close` saves the conversation. Use `orch agent send <name> --file <question>` for all three roles. An inactive worker or closed reviewer answers in the conversation only. Read it with `orch agent screen <name>`. A council returns its next answer through `orch agent result`. A missing session or ambiguous assignment prevents automatic recovery.

If cleanup removed the checkout, a conversation can use an empty directory at the original worker or reviewer path. Closing removes only the same empty directory. No branch or write authority returns with it. Close a reviewer conversation before using `orch agent round <name> --target <head>` to recreate the checkout and assess a new version. For worker repairs, verify the assignment is active and still authorizes the change.
