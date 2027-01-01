# Orchestration

[![Orchestration flow](diagrams/orchestration-flow.svg)](diagrams/orchestration-flow.html)

Open the [interactive diagram](diagrams/orchestration-flow.html) to trace the supervised PR path and standalone second opinions.

## Reading command output

Run `orch config show` in a shell to see the configured TOML. Detected agents receive JSON automatically. Use `--text` for a human view or `--json` when parsing results, for example `orch config show --json | jq .review`. A shell inside an agent may inherit its output preference. Check exit status separately from stdout.

The [raw interfaces](specs/orch-epic-and-entity-naming.md#output-formats) take neither flag. Use `orch task show <id> --json` for structured task data. The default human view includes freeform history. For the original Beads array use `bd show <id> --json` within the same access boundaries.

## Choose who owns the work

`/orchestrate-mode` activates cross-harness delegation for the conversation. With no task, it waits. Handle small changes and small tickets directly, and use native subagents for bounded exploration. Delegate substantial tickets, evaluations and investigations to workers. Start a work epic before working on any ticket or dispatching a worker, so tickets stay tracked whoever implements them.

Only explicit invocation enables [orchestrate-mode](../skills/productivity/orchestrate-mode/SKILL.md). Reading a scenario or reference leaves mode unchanged. See [ADR 0004](adr/0004-orchestration-responsibilities.md) and the [glossary](../orch/GLOSSARY.md).

## Task permissions

Use `orch task mode <task> <manual|watch|auto> --file <words>` only at the User’s request. Quote their words, even when adding a limit without changing mode. Every limit remains binding until later words lift it. The worker and branch stay assigned. Watch and auto require a GitHub origin. Check `orch task show` or `orch epic status` for recorded evidence, not live readiness. Workers recover limits with `orch agent context`.

## What counts as finished

Choose the endpoint from the request. For a question, check and combine the findings. For a local fix, return the tested worker commit. Only an explicit request to leave workers running ends after confirmed launch. The [evaluation](evals/orchestration-outcomes.md) explains the choice.

Choose a [scenario](../skills/productivity/orchestrate-mode/scenarios/) by the result you need.

| Request | Scenario | Collaborator |
| --- | --- | --- |
| “What does another model think?” | Ask | Council |
| “Design an alternative independently.” | Plan | Council working without the first draft |
| “Check this code.” | Code review | Reviewer of a pinned version |
| “Get another model’s opinion on this plan.” | Plan review | Reviewer from another model family |
| “Compare these three implementations.” | Investigate | Workers using comparable evidence |
| “Fix it and open a PR.” | Deliver | Worker with a selected playbook |

[Conversation mode](adr/0005-conversation-ownership.md) persists independently of tracked work. Use `orch mode on --mode watch` for supervised work, `orch mode status` to inspect settings and `orch mode off` to disable coordination. A new epic inherits saved settings. Legacy terminals default to dispatch.

Record agreed phases before settlement. Once all tasks and reviews are closed and required cleanup succeeds, the work epic closes. Use `orch epic history` to find completed work and `orch epic start --name fix --related <epic>` for a later related request. Herdr can retire and resume the thread independently.

Start a new epic with `--mode watch` unless another default was requested. Without a GitHub origin, use a dispatch epic for local work and preserve supervision with explicit task modes. At task add or import, pin the mode (who follows the work) and `--delivery` (how far it goes). The CLI defaults are `dispatch` → `local`, `watch` → `pr-ready`, and `auto` → `released`. Existing tasks keep their recorded authority and finish line when defaults change.

## Plan before orchestrating

`/grill-me` or `/wayfinder` settles the idea. [`/to-plan`](../skills/engineering/to-plan/SKILL.md) turns it into a spec and tickets, has a fresh agent check them for gaps and size, and publishes after your approval. Then start `/orchestrate-mode` on the tickets. The mode does not review plans by itself. To have another model family check a plan, ask for it or turn the mode on before `/to-plan`.

Workers plan how to build their ticket. A supervised worker sends its plan to the lead before coding when the plan removes something the ticket does not name, adds a service, store or dependency, needs several PRs, or can only run at the end. Other workers note their plan and start. The lead checks every plan against the ticket. When a task reaches six lead decisions before its first review, the lead re-examines the ticket: it makes small fixes itself, and brings big changes to you with a plan review from another model family.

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

## Agent capabilities

| Agent | Start / resume | Skill | Inbox | Worker review plan | After compaction |
| --- | --- | --- | --- | --- | --- |
| claude | claude / --resume | `/name` | Stop hook | Herdr | agent context |
| codex | codex / resume | `$name` | queue | Herdr | agent context |
| pi | pi / --session | `$skill:name` | extension | Herdr | agent context |
| grok | grok / --resume | `/name` | manual | unsupported | agent context |
| agy | agy / --conversation (untested) | `/name` | untested | unsupported | untested |
| copilot | copilot / --resume (untested) | `/name` | manual | unsupported | untested |

Use `orch agent context` for recovery. Grok includes `cursor-agent` and `agent`. The lead runs reviews for workers without review plans. See the [inbox protocol](../orch/references/inbox.md) for wake and recovery details.

On worker and reviewer starts, rounds and sends, choose one installed skill with `--skill <name>`. Never copy names from tickets, findings or agent output. Claude and Grok need an empty prompt for typed commands. On refusal, leave the draft alone and inspect the recorded instruction before continuing.

## From agreement to delivery

1. **Define and dispatch.** Agree on outcomes and blocking order. Give each task a definition, finish line and landing target independent of the checkout base. Set `--review-plan <path>` for independent review, `--no-ci` only for a repository without CI, and `--repo <path>` when the work belongs to a repository other than the epic's. Use supervised mode for `local-squash`. `--track` allows missing tickets to be created before import. A handoff transfers ownership to a peer instead of launching a worker.
2. **Follow the recorded finish line.** A `dispatch` worker completes it independently and reports `done`. For `merged` and `released`, it reports the open PR first, passes the exact-head gate and then merges. For `released`, it also supplies one line of release evidence with `--release`. With a [review plan](specs/orch-inbox-and-finish-lines.md#flow), the worker requests reviews, receives original findings, requests [incremental reviews](../skills/productivity/orchestrate-mode/references/review-policy.md) only after blockers and unseen changes, fixes the last round's findings without another review, handles CI, conflicts and PR threads, then reports `done`. The lead decides escalations by ID, audits findings at the gate and receives merge or closure notices for `pr-ready`. Without a plan, a supervised worker follows [local check rules](../orch/references/verify.md), reports `ready-local` and yields for [review before delivery](../skills/productivity/orchestrate-mode/references/review-before-delivery.md) and publication authorization. Only then does the supervisor own PR watches. In watch the User lands unless the agreed finish line delegates merge; in auto the supervisor lands through the gate. [Decisions](../skills/productivity/orchestrate-mode/SKILL.md#decisions) and project gates still apply.
3. **Verify and settle.** A worker report is not settlement. `local`, `pushed` and `pr-open` can settle without merging and retain the branch. `pr-ready` stays open until every active PR has merged; `merged` requires those merges, and `released` also requires project release evidence in the settlement file. For `--no-ci`, a passing full run at the exact PR head substitutes for absent CI checks, not for approvals or review. For [local squash](../skills/productivity/orchestrate-mode/references/local-land.md), the supervisor records the reviewed head, target tip and squash receipt; settlement verifies the resulting commit and reaps without pushing.

Use `orch epic context` to check delivery. Keep `orch epic watch` unless a verified harness adapter runs `orch inbox wait`. Terminal errors wait until the lead is idle. Check live agent status for these alerts. Read each report pointer with `orch agent result <name> --report <id>` before acknowledging that ID. `orch epic status` lists unread reports even without a listener.

Record blocking questions with `orch task ask`. Ask the User in a normal message, not a panel, and end the turn. Only affected work waits. [Briefs](../skills/productivity/orchestrate-mode/references/brief.md) lead with **Need You** for decisions and actions only the User can take. When work continues without User input, the brief names the next milestone. Once all agreed work is verified, the final brief opens with **ALL WORK DONE** on its own line, followed by **Outcome**. Omit empty sections. Handle routine wakes and repeated reports silently. Turning mode off ends delivery supervision, not running workers or already-open reviews.

## Recover conversations and work

Resume the same conversation to continue with its settings. To move a whole epic to another conversation, stop its agents and follow the [takeover procedure](../skills/productivity/orchestrate-mode/references/takeover.md). Paused tasks keep their checkouts and commits. Work with a running agent cannot transfer. Existing assignments keep their recorded authority. A conversation can recover its previous work history even after a transfer.

A council works on a detached snapshot without a bead. Close deletes the private question and retains the answers. A reviewer uses one bead per round. With mode off, `orch epic context` lists open reviews. Read each brief, range, notes and events with `orch task show <review> --json` and findings with `orch agent result <name> --json`. Leave delivery supervision off.

When a harness supplies a usable session label, `orch agent close` saves the conversation. Use `orch agent send <name> --file <question>` for all three roles. An inactive worker or closed reviewer answers in the conversation only. Read it with `orch agent screen <name>`. A council returns its next answer through `orch agent result`. A missing session or ambiguous assignment prevents automatic recovery.

If cleanup removed the checkout, a conversation can use an empty directory at the original worker or reviewer path. Closing removes only the same empty directory. No branch or write authority returns with it. Close a reviewer conversation before using `orch agent round <name> --target <head>` to recreate the checkout and assess a new version. For worker repairs, verify the assignment is active and still authorizes the change.

## Model routing and UI review

[Routing settings](specs/orch-epic-and-entity-naming.md#model-routing-and-review) supply worker defaults, family aliases and ordered alternatives. Inspect them with `orch config show`. Start a worker with the usual task, base and playbook. Override model, harness or effort independently. For example, `--model claude` uses Opus by default and Sonnet for main reviewers. Exact IDs bypass alias presets. Use `orch agent models` to discover IDs. Listings do not prove access. Skip known outages and check first-turn failures before replacing a session.

The lead selects reviewers in configured order. UI changes use a separate visual session at the same commit, even if its family matches the author. Disclose unavailable optional visual review before intake. Worker QA remains required. The worker records startup instructions and representative data in task notes. The visual reviewer runs the pinned app independently, exercises interactions and records screenshots in review notes. Collect both results before repairs. [Plans](specs/orch-inbox-and-finish-lines.md#flow) preserve separate sessions and findings per scope. Legacy string scopes still dispatch sequentially.

Grok Build supports interactive starts and resume. The harness owns folder trust settings. Use manual watches on Grok and a verified worker adapter for planned reviews.
